import { Client, ConnectConfig, ParsedKey, SFTPWrapper, Stats, utils as sshUtils } from "ssh2";
import { execFile, execFileSync } from "child_process";
import { promises as dns } from "dns";
import { isIP } from "net";
import { createHash } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { posix } from "path";
import SSHConfig from "ssh-config";

export interface SshSettings {
	/** Hostname, IP, or a Host alias from ~/.ssh/config */
	host: string;
	/** 0 = take from ~/.ssh/config, else 22 */
	port: number;
	/** blank = take from ~/.ssh/config, else the local user name */
	username: string;
	/** blank = IdentityFile from ~/.ssh/config, else ~/.ssh/id_ed25519 / id_ecdsa / id_rsa */
	privateKeyPath: string;
	passphrase: string;
	useAgent: boolean;
	/** Pinned host key, OpenSSH style: SHA256:xxxx */
	hostFingerprint: string;
}

export interface RemoteEntry {
	name: string;
	path: string;
	isDir: boolean;
	size: number;
	/** seconds since epoch */
	mtime: number;
}

export interface Target {
	host: string;
	port: number;
	username: string;
	/** First key that will be tried, for messages. */
	keyPath: string | null;
	/** Every private key file to try, in order. */
	keyPaths: string[];
	/** Where host/user/keys came from. */
	source: "ssh" | "config" | "settings";
	/** ProxyJump/ProxyCommand from the config, which this plugin cannot follow. */
	proxy?: string;
}

export function expandHome(p: string): string {
	if (p === "~") return os.homedir();
	if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
	return p;
}

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/** Turns an Include pattern (may contain * and ?) into the matching files, sorted like OpenSSH does. */
function expandInclude(pattern: string, sshDir: string): string[] {
	let p = expandHome(pattern.replace(/^"(.*)"$/, "$1"));
	if (!path.isAbsolute(p)) p = path.join(sshDir, p);
	const dir = path.dirname(p);
	const base = path.basename(p);
	if (!/[*?]/.test(base)) return fs.existsSync(p) ? [p] : [];
	const re = new RegExp("^" + base.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$");
	try {
		return fs.readdirSync(dir).filter((n) => re.test(n)).sort().map((n) => path.join(dir, n));
	} catch {
		return [];
	}
}

/**
 * Reads an ssh config file with every Include line replaced by the files it names,
 * so aliases kept in included files (for example ~/.ssh/config.alias) are found.
 */
export function readSshConfigText(file: string, sshDir: string, depth = 0): string {
	if (depth > 16 || !fs.existsSync(file)) return "";
	const out: string[] = [];
	for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
		const m = /^\s*include\s*[=\s]\s*(.+?)\s*$/i.exec(line);
		if (!m) {
			out.push(line);
			continue;
		}
		for (const pat of m[1].match(/"[^"]*"|\S+/g) ?? []) {
			for (const inc of expandInclude(pat, sshDir)) out.push(readSshConfigText(inc, sshDir, depth + 1));
		}
	}
	return out.join("\n");
}

/** Settings for one alias from ~/.ssh/config, with keys lower-cased (ssh keywords are case-insensitive). */
export function lookupSshConfig(alias: string): Record<string, string | undefined> {
	const sshDir = path.join(os.homedir(), ".ssh");
	const text = readSshConfigText(path.join(sshDir, "config"), sshDir);
	if (!text.trim()) return {};
	const computed = SSHConfig.parse(text).compute(alias);
	const result: Record<string, string | undefined> = {};
	// OpenSSH uses the first value it sees for each keyword, in file order.
	const files: string[] = [];
	for (const [k, v] of Object.entries(computed)) {
		const key = k.toLowerCase();
		if (key === "identityfile") files.push(...(Array.isArray(v) ? v : [v]));
		if (result[key] === undefined) result[key] = first(v);
	}
	if (files.length) result.identityfiles = files.join("\n");
	return result;
}

/** Parses the output of `ssh -G host`: one "keyword value" per line, keywords in lower case. */
export function parseSshG(out: string): Map<string, string[]> {
	const m = new Map<string, string[]>();
	for (const line of out.split(/\r?\n/)) {
		const i = line.indexOf(" ");
		if (i <= 0) continue;
		const k = line.slice(0, i).toLowerCase();
		const v = line.slice(i + 1).trim();
		m.set(k, [...(m.get(k) ?? []), v]);
	}
	return m;
}

/** Finds the ssh program. GUI apps on macOS may not have the shell's PATH. */
function sshProgram(): string | null {
	if (process.env.SSH_REMOTE_VAULT_NO_SSH_G) return null;
	const candidates = process.platform === "win32" ? [path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe"), "ssh.exe"] : ["/usr/bin/ssh", "/opt/homebrew/bin/ssh", "/usr/local/bin/ssh"];
	for (const c of candidates) if (!path.isAbsolute(c) || fs.existsSync(c)) return c;
	return null;
}

/**
 * Asks the installed OpenSSH client how it would connect (`ssh -G`). That applies every rule ssh itself
 * uses: Include, Match, Host patterns, tokens and system-wide defaults. Returns null if ssh is not available.
 */
export function sshEffectiveConfig(alias: string): Map<string, string[]> | null {
	const prog = sshProgram();
	if (!prog || alias.startsWith("-")) return null;
	try {
		// SSH_REMOTE_VAULT_SSH_CONFIG lets the tests point ssh at a config file of their own.
		const cfg = process.env.SSH_REMOTE_VAULT_SSH_CONFIG;
		const out = execFileSync(prog, [...(cfg ? ["-F", cfg] : []), "-G", alias], { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
		const m = parseSshG(out);
		return m.has("hostname") ? m : null;
	} catch {
		return null;
	}
}

function expandTokens(p: string, host: string, user: string): string {
	return expandHome(p).replace(/%([%dhruiLl])/g, (_, t: string) => {
		switch (t) {
			case "%": return "%";
			case "d": return os.homedir();
			case "h": return host;
			case "r": return user;
			case "u": return os.userInfo().username;
			default: return "%" + t;
		}
	});
}

const DEFAULT_KEYS = ["id_ed25519", "id_ecdsa", "id_rsa"];

/** Combine plugin settings with the SSH configuration (settings win, ssh's own view of the config fills the blanks). */
export function resolveTarget(s: SshSettings): Target {
	const alias = s.host.trim();
	let host = alias;
	let port = s.port || 0;
	let username = s.username.trim();
	let configKeys: string[] = [];
	let source: Target["source"] = "settings";
	let proxy: string | undefined;

	const g = alias ? sshEffectiveConfig(alias) : null;
	if (g) {
		source = "ssh";
		host = g.get("hostname")?.[0] || alias;
		if (!port) port = parseInt(g.get("port")?.[0] ?? "", 10) || 0;
		if (!username) username = g.get("user")?.[0] ?? "";
		configKeys = g.get("identityfile") ?? [];
		const pj = g.get("proxyjump")?.[0];
		const pc = g.get("proxycommand")?.[0];
		if (pj && pj !== "none") proxy = `ProxyJump ${pj}`;
		else if (pc && pc !== "none") proxy = `ProxyCommand ${pc}`;
	} else if (alias) {
		try {
			const c = lookupSshConfig(alias);
			if (Object.keys(c).length) source = "config";
			host = c.hostname || alias;
			if (!port && c.port) port = parseInt(c.port, 10) || 0;
			if (!username && c.user) username = c.user;
			configKeys = c.identityfiles ? c.identityfiles.split("\n") : [];
			if (c.proxyjump && c.proxyjump !== "none") proxy = `ProxyJump ${c.proxyjump}`;
			else if (c.proxycommand && c.proxycommand !== "none") proxy = `ProxyCommand ${c.proxycommand}`;
		} catch {
			/* unreadable or odd ssh config: fall back to plain settings */
		}
	}

	if (!port) port = 22;
	if (!username) username = os.userInfo().username;

	const keyPaths: string[] = [];
	const add = (p: string) => {
		const full = expandTokens(p, host, username);
		if (!keyPaths.includes(full) && fs.existsSync(full)) keyPaths.push(full);
	};
	if (s.privateKeyPath.trim()) add(s.privateKeyPath.trim());
	configKeys.forEach(add);
	if (!configKeys.length) DEFAULT_KEYS.forEach((n) => add(path.join(os.homedir(), ".ssh", n)));
	// A key path set in the plugin that does not exist is still reported, so the error can name it.
	const wanted = s.privateKeyPath.trim() ? expandHome(s.privateKeyPath.trim()) : null;
	return { host, port, username, keyPath: keyPaths[0] ?? wanted, keyPaths, source, ...(proxy ? { proxy } : {}) };
}

/** Same format as `ssh-keygen -lf`: SHA256:<base64 without padding> */
export function fingerprintOf(hostKey: Buffer): string {
	return "SHA256:" + createHash("sha256").update(hostKey).digest("base64").replace(/=+$/, "");
}

/** The ssh-agent socket, as ssh would find it. */
function agentSocket(): string | undefined {
	const sock = process.env.SSH_AUTH_SOCK;
	if (sock && fs.existsSync(sock)) return sock;
	if (process.platform === "win32") return "\\\\.\\pipe\\openssh-ssh-agent";
	return undefined;
}

export interface AuthPlan {
	/** Methods ssh2 will try, in order. */
	methods: NonNullable<ConnectConfig["authHandler"]> & object[];
	/** Human-readable list of what will be tried, for error messages. */
	tried: string[];
	/** Keys that need a passphrase we do not have. */
	locked: string[];
}

/** Like ssh: try the agent (if running), then every key file. Keys that cannot be opened are skipped and reported. */
export function planAuth(s: SshSettings, t: Target): AuthPlan {
	const methods: object[] = [];
	const tried: string[] = [];
	const locked: string[] = [];
	const sock = agentSocket();
	const agentAllowed = s.useAgent || process.platform !== "win32";
	// An explicit key in the plugin settings goes first, then the agent, then keys from the config.
	const explicit = s.privateKeyPath.trim() ? t.keyPaths.slice(0, 1) : [];
	const rest = t.keyPaths.slice(explicit.length);
	const addKey = (file: string) => {
		let data: Buffer;
		try {
			data = fs.readFileSync(file);
		} catch {
			return;
		}
		const key: ParsedKey | Error = sshUtils.parseKey(data, s.passphrase || undefined);
		if (key instanceof Error) {
			if (/encrypted|passphrase/i.test(key.message)) locked.push(file);
			return;
		}
		if (!key.isPrivateKey()) return;
		methods.push({ type: "publickey", username: t.username, key: data, passphrase: s.passphrase || undefined });
		tried.push(file.replace(os.homedir(), "~"));
	};
	explicit.forEach(addKey);
	if (sock && agentAllowed) {
		methods.push({ type: "agent", username: t.username, agent: sock });
		tried.unshift("ssh-agent");
	}
	rest.forEach(addKey);
	return { methods: methods as AuthPlan["methods"], tried, locked };
}

function buildConfig(s: SshSettings, t: Target, plan: AuthPlan): ConnectConfig {
	return {
		host: t.host,
		port: t.port,
		username: t.username,
		readyTimeout: 20000,
		keepaliveInterval: 15000,
		keepaliveCountMax: 4,
		authHandler: plan.methods,
	};
}

/** Adds what was tried to a login error, so the message says which user and keys were used. */
function explainAuthError(err: Error, t: Target, plan: AuthPlan): Error {
	if (!/All configured authentication methods failed/i.test(err.message)) return err;
	const parts = [`Logged in as "${t.username}" to ${t.host}:${t.port}`, `tried ${plan.tried.length ? plan.tried.join(", ") : "nothing"}`];
	if (plan.locked.length) parts.push(`skipped passphrase-protected ${plan.locked.map((f) => f.replace(os.homedir(), "~")).join(", ")} (enter the passphrase or load it into ssh-agent)`);
	const e = new Error(`All configured authentication methods failed. ${parts.join("; ")}.`);
	return e;
}

function run(cmd: string, args: string[]): Promise<string> {
	return new Promise((resolve) => {
		execFile(cmd, args, { encoding: "utf8", timeout: 4000, windowsHide: true }, (_err, stdout) => resolve(stdout ?? ""));
	});
}

/** Finds the IPv4 address of a Bonjour (.local) name with the macOS system tools, which always use mDNSResponder. */
async function resolveMdnsMac(name: string): Promise<string | null> {
	const cache = await run("/usr/bin/dscacheutil", ["-q", "host", "-a", "name", name]);
	const a = /ip_address:\s*(\d+\.\d+\.\d+\.\d+)/.exec(cache)?.[1];
	if (a) return a;
	const ping = await run("/sbin/ping", ["-c", "1", "-t", "2", name]);
	return /PING [^(]*\((\d+\.\d+\.\d+\.\d+)\)/.exec(ping)?.[1] ?? null;
}

/**
 * Turns a host name into an address to connect to. Node's resolver inside Obsidian can fail on
 * Bonjour names such as "mymac.local" even when Terminal's ssh resolves them, so on macOS those
 * fall back to the system's own lookup. Other failures are passed on unchanged.
 */
export async function resolveAddress(host: string): Promise<string> {
	if (isIP(host)) return host;
	try {
		// Keep the name when it resolves, so the connection can try every address the name has.
		await dns.lookup(host);
		return host;
	} catch (e) {
		if (/\.local\.?$/i.test(host) && process.platform === "darwin") {
			const ip = await resolveMdnsMac(host.replace(/\.$/, ""));
			if (ip) return ip;
		}
		throw e;
	}
}

/** Connects just far enough to read the server's host key, then hangs up. */
export async function fetchHostFingerprint(s: SshSettings): Promise<string> {
	const t = resolveTarget(s);
	const address = await resolveAddress(t.host);
	return new Promise((resolve, reject) => {
		const client = new Client();
		let fp = "";
		const done = (err?: Error) => {
			client.end();
			if (fp) resolve(fp);
			else reject(err ?? new Error("Connection closed before the host key was received"));
		};
		client.on("error", (e) => done(e));
		client.on("close", () => done());
		client.connect({
			host: address,
			port: t.port,
			username: t.username,
			readyTimeout: 15000,
			hostVerifier: (key: Buffer) => {
				fp = fingerprintOf(key);
				return false; // abort: we only wanted the key
			},
		});
	});
}

function statRaw(sftp: SFTPWrapper, p: string): Promise<Stats> {
	return new Promise((resolve, reject) => sftp.stat(p, (err, st) => (err ? reject(err) : resolve(st))));
}

function isNoSuchFile(e: unknown): boolean {
	const err = e as { code?: number | string; message?: string };
	return err?.code === 2 || err?.code === "ENOENT" || /no such file/i.test(err?.message ?? "");
}

function isConnectionError(e: unknown): boolean {
	const msg = (e as Error)?.message ?? "";
	return /not connected|no response from server|connection lost|channel open failure|ECONNRESET|EPIPE|socket/i.test(msg);
}

export function friendlyError(e: unknown): string {
	const msg = (e as Error)?.message ?? String(e);
	if (/Host denied|verification failed/i.test(msg)) return "Host key does not match the pinned fingerprint. If the server was reinstalled, forget the pinned key in settings and trust it again.";
	if (/All configured authentication methods failed/i.test(msg)) {
		const detail = msg.replace(/^All configured authentication methods failed\.?\s*/i, "");
		return `The server refused the login.${detail ? " " + detail : ""} Check that the username is right and that one of these keys is allowed on the server.`;
	}
	if (/Encrypted private key detected/i.test(msg)) return "The private key is passphrase-protected. Enter the passphrase in settings or enable ssh-agent.";
	if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) {
		const name = /(?:ENOTFOUND|EAI_AGAIN)\s+(\S+)/.exec(msg)?.[1];
		const local = /\.local$/i.test(name ?? "");
		const mac = process.platform === "darwin";
		const hint = local && mac
			? " Names ending in .local need macOS to let Obsidian use the local network: System Settings > Privacy & Security > Local Network > turn on Obsidian, then restart Obsidian. You can also use the IP address."
			: " Check the host setting, or that the alias in your SSH config has a HostName this computer can resolve.";
		return `Host not found${name ? `: "${name}"` : ""}.${hint}`;
	}
	if (/ECONNREFUSED/i.test(msg)) return "Connection refused. Is sshd running and the port correct?";
	if (/Timed out|ETIMEDOUT/i.test(msg)) return "Connection timed out.";
	return msg;
}

export class SftpSession {
	private client: Client | null = null;
	private sftp: SFTPWrapper | null = null;
	private connecting: Promise<SFTPWrapper> | null = null;
	private home: string | null = null;

	constructor(private getSettings: () => SshSettings) {}

	get connected(): boolean {
		return this.sftp !== null;
	}

	private reset(): void {
		this.client = null;
		this.sftp = null;
		this.home = null;
	}

	disconnect(): void {
		const c = this.client;
		this.reset();
		try {
			c?.end();
		} catch {
			/* already closed */
		}
	}

	private async getSftp(): Promise<SFTPWrapper> {
		if (this.sftp) return this.sftp;
		if (!this.connecting) {
			this.connecting = this.open().finally(() => {
				this.connecting = null;
			});
		}
		return this.connecting;
	}

	async connect(): Promise<void> {
		await this.getSftp();
	}

	private open(): Promise<SFTPWrapper> {
		const s = this.getSettings();
		if (!s.host.trim()) return Promise.reject(new Error("No host configured. Open the plugin settings."));
		if (!s.hostFingerprint) return Promise.reject(new Error("Host key not trusted yet. Open the plugin settings and press 'Test connection'."));
		const t = resolveTarget(s);
		if (t.proxy) return Promise.reject(new Error(`This host uses ${t.proxy} in your SSH config, which the plugin cannot follow yet. Connect to a host it can reach directly.`));
		const plan = planAuth(s, t);
		const cfg = buildConfig(s, t, plan);
		if (!plan.methods.length) {
			const lockedMsg = plan.locked.length ? ` ${plan.locked.join(", ")} needs a passphrase: enter it in settings or add the key to ssh-agent.` : "";
			return Promise.reject(new Error(`No usable private key found${t.keyPath ? ` (looked for ${t.keyPath})` : ""} and no ssh-agent is running.${lockedMsg} Set the key path in settings.`));
		}
		cfg.hostVerifier = (key: Buffer) => fingerprintOf(key) === s.hostFingerprint;

		return resolveAddress(t.host).then((address) => new Promise<SFTPWrapper>((resolve, reject) => {
			cfg.host = address;
			const client = new Client();
			let settled = false;
			client.on("ready", () => {
				client.sftp((err, sftp) => {
					if (err) {
						client.end();
						settled = true;
						return reject(err);
					}
					this.client = client;
					this.sftp = sftp;
					settled = true;
					resolve(sftp);
				});
			});
			client.on("error", (err) => {
				if (this.client === client || !settled) this.reset();
				if (!settled) {
					settled = true;
					reject(explainAuthError(err, t, plan));
				}
			});
			client.on("close", () => {
				if (this.client === client) this.reset();
				if (!settled) {
					settled = true;
					reject(new Error("Connection closed"));
				}
			});
			client.connect(cfg);
		}));
	}

	private async run<T>(fn: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
		try {
			return await fn(await this.getSftp());
		} catch (e) {
			if (!isConnectionError(e)) throw e;
			this.disconnect();
			return await fn(await this.getSftp());
		}
	}

	/** Remote home directory (what `~` means for this login). */
	async homeDir(): Promise<string> {
		if (this.home) return this.home;
		const h = await this.run(
			(sftp) => new Promise<string>((resolve, reject) => sftp.realpath(".", (err, p) => (err ? reject(err) : resolve(p)))),
		);
		this.home = h;
		return h;
	}

	/** Expands "~" and normalises; always returns an absolute POSIX path. */
	async resolveRemotePath(p: string): Promise<string> {
		const t = p.trim() || "~";
		if (t === "~") return this.homeDir();
		if (t.startsWith("~/")) return posix.join(await this.homeDir(), t.slice(2));
		return posix.normalize(t);
	}

	readdir(dir: string): Promise<RemoteEntry[]> {
		return this.run(
			(sftp) =>
				new Promise<RemoteEntry[]>((resolve, reject) => {
					sftp.readdir(dir, (err, list) => {
						if (err) return reject(err);
						void (async () => {
							const out: RemoteEntry[] = [];
							for (const e of list) {
								if (e.filename === "." || e.filename === "..") continue;
								const full = posix.join(dir, e.filename);
								let a: Stats = e.attrs;
								try {
									if (a.isSymbolicLink()) a = await statRaw(sftp, full); // follow links
								} catch {
									continue; // dangling link
								}
								out.push({ name: e.filename, path: full, isDir: a.isDirectory(), size: a.size, mtime: a.mtime });
							}
							resolve(out);
						})();
					});
				}),
		);
	}

	stat(p: string): Promise<RemoteEntry | null> {
		return this.run(async (sftp) => {
			try {
				const a = await statRaw(sftp, p);
				return { name: posix.basename(p), path: p, isDir: a.isDirectory(), size: a.size, mtime: a.mtime };
			} catch (e) {
				if (isNoSuchFile(e)) return null;
				throw e;
			}
		});
	}

	readFile(p: string): Promise<Buffer> {
		return this.run(
			(sftp) =>
				new Promise<Buffer>((resolve, reject) => {
					const chunks: Buffer[] = [];
					const rs = sftp.createReadStream(p);
					rs.on("data", (c: Buffer) => chunks.push(c));
					rs.on("error", reject);
					rs.on("end", () => resolve(Buffer.concat(chunks)));
				}),
		);
	}

	writeFile(p: string, data: Buffer): Promise<void> {
		return this.run(
			(sftp) =>
				new Promise<void>((resolve, reject) => {
					const ws = sftp.createWriteStream(p);
					ws.on("error", reject);
					ws.on("close", () => resolve());
					ws.end(data);
				}),
		);
	}

	/** mkdir -p */
	async mkdirp(dir: string): Promise<void> {
		const parts = dir.split("/").filter(Boolean);
		let cur = dir.startsWith("/") ? "/" : "";
		for (const part of parts) {
			cur = posix.join(cur, part);
			const st = await this.stat(cur);
			if (st) {
				if (!st.isDir) throw new Error(`${cur} exists and is not a directory`);
				continue;
			}
			await this.run((sftp) => new Promise<void>((resolve, reject) => sftp.mkdir(cur, (err) => (err ? reject(err) : resolve()))));
		}
	}

	rename(from: string, to: string): Promise<void> {
		return this.run((sftp) => new Promise<void>((resolve, reject) => sftp.rename(from, to, (err) => (err ? reject(err) : resolve()))));
	}

	unlink(p: string): Promise<void> {
		return this.run((sftp) => new Promise<void>((resolve, reject) => sftp.unlink(p, (err) => (err ? reject(err) : resolve()))));
	}

	rmdir(p: string): Promise<void> {
		return this.run((sftp) => new Promise<void>((resolve, reject) => sftp.rmdir(p, (err) => (err ? reject(err) : resolve()))));
	}
}
