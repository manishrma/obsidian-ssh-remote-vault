import { Client, ConnectConfig, SFTPWrapper, Stats } from "ssh2";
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
	keyPath: string | null;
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
	for (const [k, v] of Object.entries(computed)) {
		const key = k.toLowerCase();
		if (result[key] === undefined) result[key] = first(v);
	}
	return result;
}

/** Combine plugin settings with ~/.ssh/config (settings win, config fills the blanks). */
export function resolveTarget(s: SshSettings): Target {
	const alias = s.host.trim();
	let host = alias;
	let port = s.port || 0;
	let username = s.username.trim();
	let keyPath = s.privateKeyPath.trim();

	try {
		if (alias) {
			const c = lookupSshConfig(alias);
			host = c.hostname || alias;
			if (!port && c.port) port = parseInt(c.port, 10) || 0;
			if (!username && c.user) username = c.user;
			if (!keyPath && c.identityfile) keyPath = c.identityfile;
		}
	} catch {
		/* unreadable or odd ssh config: fall back to plain settings */
	}

	if (!port) port = 22;
	if (!username) username = os.userInfo().username;
	if (!keyPath) {
		for (const name of ["id_ed25519", "id_ecdsa", "id_rsa"]) {
			const candidate = path.join(os.homedir(), ".ssh", name);
			if (fs.existsSync(candidate)) {
				keyPath = candidate;
				break;
			}
		}
	}
	return { host, port, username, keyPath: keyPath ? expandHome(keyPath) : null };
}

/** Same format as `ssh-keygen -lf`: SHA256:<base64 without padding> */
export function fingerprintOf(hostKey: Buffer): string {
	return "SHA256:" + createHash("sha256").update(hostKey).digest("base64").replace(/=+$/, "");
}

function buildConfig(s: SshSettings, t: Target): ConnectConfig {
	const cfg: ConnectConfig = {
		host: t.host,
		port: t.port,
		username: t.username,
		readyTimeout: 20000,
		keepaliveInterval: 15000,
		keepaliveCountMax: 4,
	};
	if (t.keyPath && fs.existsSync(t.keyPath)) {
		cfg.privateKey = fs.readFileSync(t.keyPath);
		if (s.passphrase) cfg.passphrase = s.passphrase;
	}
	if (s.useAgent) {
		const sock = process.env.SSH_AUTH_SOCK || (process.platform === "win32" ? "\\\\.\\pipe\\openssh-ssh-agent" : undefined);
		if (sock) cfg.agent = sock;
	}
	return cfg;
}

/** Connects just far enough to read the server's host key, then hangs up. */
export function fetchHostFingerprint(s: SshSettings): Promise<string> {
	const t = resolveTarget(s);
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
			host: t.host,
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
	if (/All configured authentication methods failed/i.test(msg)) return "Authentication failed. Check the username, key path/passphrase, or that the key is in ~/.ssh/authorized_keys on the remote.";
	if (/Encrypted private key detected/i.test(msg)) return "The private key is passphrase-protected. Enter the passphrase in settings or enable ssh-agent.";
	if (/ENOTFOUND|EAI_AGAIN/i.test(msg)) {
		const name = /(?:ENOTFOUND|EAI_AGAIN)\s+(\S+)/.exec(msg)?.[1];
		return `Host not found${name ? `: "${name}"` : ""}. Check the host setting, or that the alias in ~/.ssh/config (or a file it includes) has a HostName this computer can resolve.`;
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
		const cfg = buildConfig(s, t);
		if (!cfg.privateKey && !cfg.agent) {
			return Promise.reject(new Error(`No private key found${t.keyPath ? ` at ${t.keyPath}` : ""} and ssh-agent is off. Set the key path in settings.`));
		}
		cfg.hostVerifier = (key: Buffer) => fingerprintOf(key) === s.hostFingerprint;

		return new Promise<SFTPWrapper>((resolve, reject) => {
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
					reject(err);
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
		});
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
