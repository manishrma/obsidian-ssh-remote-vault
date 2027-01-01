import {
	App,
	ItemView,
	Modal,
	Notice,
	Plugin,
	PluginSettingTab,
	SettingDefinitionItem,
	TAbstractFile,
	TFile,
	WorkspaceLeaf,
	debounce,
	normalizePath,
	setIcon,
} from "obsidian";
import { posix } from "path";
import { createHash } from "crypto";
import { RemoteEntry, SftpSession, SshSettings, fetchHostFingerprint, friendlyError } from "./sftp";
import { MergeModal } from "./mergeModal";
import { ProbeModal, runProbe } from "./probe";
import { FolderPickerModal } from "./folderPicker";
import { SyncMode, SyncRules, collectSyncFiles, formatFolderList, isSynced, mayContainSynced, parseFolderList } from "./syncRules";
import { RemoteOverlayAdapter, installOverlay, registerInIndex } from "./remoteAdapter";
import { decodeText, isProbablyText } from "./text";

const VIEW_TYPE = "ssh-remote-explorer";
/** The README section with the how-to clip. */
const HELP_URL = "https://github.com/manishrma/obsidian-ssh-remote-vault#how-to-use";

type MirrorMode = "folder" | "vault";

interface Settings extends Omit<SshSettings, "passphrase"> {
	/** id of the entry in Obsidian's secret storage that holds the key passphrase */
	passphraseSecret: string;
	remoteRoot: string;
	mirrorFolder: string;
	/** "folder": server files live in mirrorFolder. "vault": the remote folder maps 1:1 onto the whole vault. */
	mirrorMode: MirrorMode;
	extensions: string;
	ignoreNames: string;
	autoPullMinutes: number;
	/** Pull once shortly after Obsidian starts. */
	pullOnStartup: boolean;
	pushOnSave: boolean;
	propagateDeletes: boolean;
	/** Experimental: serve the mirror folder straight from the server instead of syncing it. */
	liveMount: boolean;
	/** Which folders take part in sync, see syncRules.ts. Stored on this machine only. */
	syncMode: SyncMode;
	/** One folder per line, relative to the remote folder. */
	syncFolders: string;
}

const DEFAULT_SETTINGS: Settings = {
	host: "",
	port: 0,
	username: "",
	privateKeyPath: "",
	passphraseSecret: "",
	useAgent: false,
	hostFingerprint: "",
	remoteRoot: "~/notes",
	mirrorFolder: "Remote",
	mirrorMode: "folder",
	extensions: "md,canvas,base,png,jpg,jpeg,gif,webp,svg,pdf,txt",
	ignoreNames: "node_modules",
	autoPullMinutes: 5,
	pullOnStartup: true,
	pushOnSave: true,
	propagateDeletes: false,
	liveMount: false,
	syncMode: "exclude",
	syncFolders: "",
};

/** What we knew about a file right after the last successful sync. */
interface FileState {
	rMtime: number; // remote mtime (s)
	rSize: number; // remote size
	lMtime: number; // local mtime (ms) right after we wrote/pushed it
	/**
	 * Remote mtime has whole-second resolution, so a server edit in the same second as our sync, with the same
	 * length, looks unchanged. Until a few seconds have passed we keep a hash of the content and compare it.
	 */
	verify?: { hash: string; at: number };
}

/** How long after a sync the remote content is checked by hash, not just by mtime and size. */
const VERIFY_WINDOW_MS = 3000;

function hashOf(data: Buffer): string {
	return createHash("sha256").update(data).digest("hex");
}

interface Persisted {
	settings: Settings;
	state: Record<string, FileState>;
}

type Choice = "remote" | "local" | "skip";
type ConflictOutcome = { kind: "remote" } | { kind: "local" } | { kind: "merged"; data: Buffer } | { kind: "skip" };
type PullResult = "downloaded" | "unchanged" | "kept-local" | "skipped";

/* ----------------------------------------------------------------------------
 * Small modal that resolves with the button the user picked (null = dismissed)
 * -------------------------------------------------------------------------- */
class ChoiceModal<T extends string> extends Modal {
	private picked: T | null = null;
	private resolver!: (v: T | null) => void;

	constructor(
		app: App,
		private heading: string,
		private body: string,
		private choices: { label: string; value: T; cta?: boolean; warning?: boolean }[],
	) {
		super(app);
	}

	ask(): Promise<T | null> {
		return new Promise((resolve) => {
			this.resolver = resolve;
			this.open();
		});
	}

	onOpen(): void {
		this.titleEl.setText(this.heading);
		this.contentEl.createEl("p", { text: this.body, cls: "ssh-remote-pre" });
		const row = this.contentEl.createDiv({ cls: "modal-button-container" });
		for (const c of this.choices) {
			const btn = row.createEl("button", { text: c.label });
			if (c.cta) btn.addClass("mod-cta");
			if (c.warning) btn.addClass("mod-warning");
			btn.onclick = () => {
				this.picked = c.value;
				this.close();
			};
		}
	}

	onClose(): void {
		this.contentEl.empty();
		this.resolver(this.picked);
	}
}

async function pool<T>(items: T[], size: number, fn: (x: T) => Promise<void>): Promise<void> {
	let i = 0;
	const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
		while (i < items.length) {
			const item = items[i++];
			await fn(item);
		}
	});
	await Promise.all(workers);
}

/* ----------------------------------------------------------------------------
 * Plugin
 * -------------------------------------------------------------------------- */
export default class SshRemotePlugin extends Plugin {
	settings: Settings = { ...DEFAULT_SETTINGS };
	state: Record<string, FileState> = {};
	session!: SftpSession;

	private statusEl!: HTMLElement;
	private pushTimers = new Map<string, number>();
	private pending = new Set<string>(); // local paths whose push failed or is queued
	private promptChain: Promise<unknown> = Promise.resolve();
	private busy = false;
	private intervalId: number | null = null;
	private rootCache: string | null = null;
	private locks = new Map<string, Promise<unknown>>();
	private overlay: RemoteOverlayAdapter | null = null;
	private removeOverlay: (() => void) | null = null;

	private persistSoon = debounce(() => void this.persist(), 2000, true);

	async onload(): Promise<void> {
		await this.loadPersisted();
		this.session = new SftpSession(() => this.sshSettings());

		this.statusEl = this.addStatusBarItem();
		this.setStatus("idle");

		this.registerView(VIEW_TYPE, (leaf) => new RemoteExplorerView(leaf, this));
		this.addRibbonIcon("server", "Open remote files (SSH)", () => void this.activateView());
		this.addSettingTab(new SshSettingTab(this.app, this));

		this.addCommand({ id: "open-explorer", name: "Open remote file explorer", callback: () => void this.activateView() });
		this.addCommand({ id: "pull-all", name: "Pull everything from remote", callback: () => void this.pullAll() });
		this.addCommand({ id: "push-pending", name: "Push pending local changes", callback: () => void this.pushPending() });
		this.addCommand({
			id: "push-current",
			name: "Push current file to remote",
			checkCallback: (checking) => {
				const f = this.app.workspace.getActiveFile();
				if (!f || !this.inMirror(f.path)) return false;
				if (!checking) void this.guard(() => this.pushFile(f.path, { force: false }).then(() => new Notice("Pushed " + f.name)));
				return true;
			},
		});
		this.addCommand({
			id: "refresh-current",
			name: "Re-download current file from remote",
			checkCallback: (checking) => {
				const f = this.app.workspace.getActiveFile();
				if (!f || !this.inMirror(f.path)) return false;
				if (!checking) void this.guard(() => this.refreshFile(f));
				return true;
			},
		});
		this.addCommand({
			id: "compare-current",
			name: "Compare current file with remote (diff and merge)",
			checkCallback: (checking) => {
				const f = this.app.workspace.getActiveFile();
				if (!f || !this.inMirror(f.path)) return false;
				if (!checking) void this.guard(() => this.compareWithRemote(f));
				return true;
			},
		});
		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, f) => {
				if (f instanceof TFile && this.inMirror(f.path)) {
					menu.addItem((item) =>
						item
							.setTitle("Compare with remote")
							.setIcon("git-compare")
							.onClick(() => void this.guard(() => this.compareWithRemote(f))),
					);
				}
			}),
		);
		this.addCommand({
			id: "disconnect",
			name: "Disconnect SSH session",
			callback: () => {
				this.session.disconnect();
				this.setStatus("idle");
				new Notice("SSH session closed");
			},
		});

		// Register vault listeners only after the initial index, so startup doesn't fire "create" for every file.
		this.app.workspace.onLayoutReady(() => {
			this.registerEvent(this.app.vault.on("modify", (f) => f instanceof TFile && this.onLocalChange(f.path)));
			this.registerEvent(this.app.vault.on("create", (f) => f instanceof TFile && this.onLocalChange(f.path)));
			this.registerEvent(this.app.vault.on("rename", (f, old) => void this.onRename(f, old)));
			this.registerEvent(this.app.vault.on("delete", (f) => void this.onDelete(f)));
		});

		this.addCommand({ id: "live-probe", name: "Experimental: run live mount probe", callback: () => void this.runLiveProbe() });
		this.addCommand({ id: "live-index", name: "Experimental: index the remote folder in the vault", callback: () => void this.indexRemoteFolder() });
		this.app.workspace.onLayoutReady(() => {
			this.applyLiveMount();
			const s = this.settings;
			if (s.pullOnStartup && s.host.trim() && s.hostFingerprint && !this.live) void this.pullAll({ quiet: true });
		});

		this.applyInterval();
	}

	onunload(): void {
		this.removeOverlay?.();
		for (const t of this.pushTimers.values()) window.clearTimeout(t);
		this.session?.disconnect();
		void this.persist();
	}

	/* ---------------- persistence ---------------- */

	private async loadPersisted(): Promise<void> {
		const data = (await this.loadData()) as Partial<Persisted> | null;
		this.settings = Object.assign({}, DEFAULT_SETTINGS, data?.settings);
		this.state = data?.state ?? {};
	}

	async persist(): Promise<void> {
		await this.saveData({ settings: this.settings, state: this.state } satisfies Persisted);
	}

	async saveSettings(): Promise<void> {
		this.rootCache = null;
		await this.persist();
		this.applyInterval();
		this.applyLiveMount();
	}

	/** True while the vault's file layer for the mirror folder is served by the server directly. */
	get live(): boolean {
		return this.overlay !== null;
	}

	private applyLiveMount(): void {
		const s = this.settings;
		const wanted = s.liveMount && s.mirrorMode !== "vault" && !!s.host.trim() && !!s.hostFingerprint;
		if (wanted && !this.overlay) {
			this.overlay = new RemoteOverlayAdapter(this.app.vault.adapter, this.session, this.mirrorRoot, () => this.rootPath(), (e) => !this.isIgnoredName(e.name));
			this.removeOverlay = installOverlay(this.app.vault, this.overlay);
			new Notice("Live remote mount is on (experimental). Sync is paused.");
		} else if (!wanted && this.overlay) {
			this.removeOverlay?.();
			this.removeOverlay = null;
			this.overlay = null;
			new Notice("Live remote mount is off");
		}
	}

	private async runLiveProbe(): Promise<void> {
		if (!this.overlay) return void new Notice("Turn on the experimental live mount in the plugin settings first.");
		await this.guard(async () => {
			new Notice("Running probe. It creates and removes a few files named _probe-* in the remote folder.", 6000);
			const rows = await runProbe({ app: this.app, overlay: this.overlay!, session: this.session, mount: this.mirrorRoot, remoteRoot: await this.rootPath() });
			new ProbeModal(this.app, rows).open();
		});
	}

	/** Lists the remote folder through the adapter and registers every file the vault does not know yet. */
	private async indexRemoteFolder(): Promise<void> {
		const overlay = this.overlay;
		if (!overlay) return void new Notice("Turn on the experimental live mount in the plugin settings first.");
		await this.guard(async () => {
			const found: string[] = [];
			const walkDir = async (dir: string): Promise<void> => {
				const { files, folders } = await overlay.list(dir);
				found.push(...files);
				for (const d of folders) await walkDir(d);
			};
			await walkDir(this.mirrorRoot);
			const todo = found.filter((p) => !this.app.vault.getAbstractFileByPath(p));
			const textExt = new Set(["md", "txt", "canvas", "base", "json", "csv"]);
			let done = 0;
			await pool(todo, 4, async (p) => {
				await registerInIndex(this.app.vault, overlay, p, textExt.has(p.split(".").pop()?.toLowerCase() ?? ""));
				done++;
			});
			new Notice(`Indexed ${done} remote file(s); ${found.length - todo.length} were already known.`);
		});
	}

	applyInterval(): void {
		if (this.intervalId !== null) window.clearInterval(this.intervalId);
		this.intervalId = null;
		const mins = this.settings.autoPullMinutes;
		if (mins > 0) {
			this.intervalId = window.setInterval(() => void this.pullAll({ quiet: true }), mins * 60_000);
			this.registerInterval(this.intervalId);
		}
	}

	/* ---------------- helpers ---------------- */

	private setStatus(s: "idle" | "busy" | "ok" | "error", detail = ""): void {
		const icon = { idle: "SSH", busy: "SSH ⟳", ok: "SSH ✓", error: "SSH ✗" }[s];
		this.statusEl.setText(detail ? `${icon} ${detail}` : icon);
		this.statusEl.setAttr("aria-label", detail || "SSH Remote Vault");
	}

	/** Run something, show errors as a Notice, keep the status bar honest. */
	async guard<T>(fn: () => Promise<T>): Promise<T | undefined> {
		try {
			const r = await fn();
			this.setStatus("ok");
			return r;
		} catch (e) {
			this.setStatus("error");
			new Notice("SSH Remote Vault: " + friendlyError(e), 8000);
			console.error("[ssh-remote-vault]", e);
			return undefined;
		}
	}

	private ask<T>(fn: () => Promise<T>): Promise<T> {
		const p = this.promptChain.then(fn, fn);
		this.promptChain = p.catch(() => undefined);
		return p;
	}

	/** Text files get the side-by-side merge window; binary or huge files get a plain either/or dialog. */
	private async resolveConflict(local: string, why: string, localData: Buffer, remoteData: Buffer): Promise<ConflictOutcome> {
		if (isProbablyText(localData) && isProbablyText(remoteData)) {
			const out = await this.ask(() =>
				new MergeModal(this.app, { path: local, reason: why, localText: decodeText(localData), remoteText: decodeText(remoteData) }).ask(),
			);
			return out.kind === "merged" ? { kind: "merged", data: Buffer.from(out.text, "utf8") } : out;
		}
		const picked = await this.ask(() =>
			new ChoiceModal<Choice>(this.app, "Sync conflict", `${local}\n\n${why}\n\nThis file cannot be shown as text, so pick one side.`, [
				{ label: "Use remote version", value: "remote", warning: true },
				{ label: "Keep my local version", value: "local", cta: true },
				{ label: "Skip", value: "skip" },
			]).ask(),
		);
		return { kind: picked ?? "skip" };
	}

	/** Carry out the user's decision for one conflicted file. */
	private async settle(local: string, rStat: RemoteEntry, remoteData: Buffer, outcome: ConflictOutcome): Promise<Choice | "merged"> {
		switch (outcome.kind) {
			case "skip":
				return "skip";
			case "remote": {
				const lMtime = await this.writeLocal(local, remoteData, rStat.mtime * 1000);
				this.state[local] = this.syncPoint(rStat, remoteData, lMtime);
				this.pending.delete(local);
				this.persistSoon();
				return "remote";
			}
			case "local":
				await this.pushFileInner(local, { force: true });
				return "local";
			case "merged":
				await this.writeLocal(local, outcome.data, Date.now());
				await this.pushFileInner(local, { force: true });
				return "merged";
		}
	}

	/** Show the side-by-side diff for the open file at any time, whether or not a sync conflict exists. */
	async compareWithRemote(file: TFile): Promise<void> {
		return this.withLock(file.path, () => this.compareWithRemoteInner(file));
	}

	private async compareWithRemoteInner(file: TFile): Promise<void> {
		const remote = await this.toRemote(file.path);
		if (!remote) return;
		const st = await this.session.stat(remote);
		if (!st) return void new Notice("This file is not on the remote yet. Push it first.");
		const remoteData = await this.session.readFile(remote);
		const localData = Buffer.from(await this.app.vault.readBinary(file));
		if (localData.equals(remoteData)) {
			const lst = await this.app.vault.adapter.stat(file.path);
			this.state[file.path] = this.syncPoint(st, remoteData, lst?.mtime ?? file.stat.mtime);
			this.persistSoon();
			return void new Notice("Identical to the remote copy");
		}
		const outcome = await this.resolveConflict(
			file.path,
			"Manual comparison. Use the arrows to copy changes from the remote side, edit the result on the right, then save.",
			localData,
			remoteData,
		);
		const r = await this.settle(file.path, st, remoteData, outcome);
		if (r === "remote") new Notice("Local file replaced with the remote version");
		else if (r === "local") new Notice("Remote file replaced with your local version");
		else if (r === "merged") new Notice("Merged result saved locally and uploaded");
	}

	/**
	 * Runs sync operations for one file one at a time. Without this, a scheduled pull and an upload of the
	 * same note could both find the conflict and open two compare windows, the second working from stale data.
	 * `waited` tells the operation that something else ran first, so anything it looked up earlier is stale.
	 */
	private async withLock<T>(key: string, fn: (waited: boolean) => Promise<T>): Promise<T> {
		const prior = this.locks.get(key);
		const run = (prior ? prior.catch(() => undefined) : Promise.resolve()).then(() => fn(!!prior));
		const tail = run.catch(() => undefined);
		this.locks.set(key, tail);
		try {
			return await run;
		} finally {
			if (this.locks.get(key) === tail) this.locks.delete(key);
		}
	}

	get wholeVault(): boolean {
		return this.settings.mirrorMode === "vault";
	}

	/** Vault folder that holds the server's files. Not used in whole-vault mode. */
	get mirrorRoot(): string {
		return normalizePath(this.settings.mirrorFolder.trim() || "Remote");
	}

	inMirror(localPath: string): boolean {
		if (this.wholeVault) {
			// Everything except Obsidian's own config folder (hidden paths are filtered separately too).
			const cfg = this.app.vault.configDir;
			return !!localPath && localPath !== "/" && localPath !== cfg && !localPath.startsWith(cfg + "/");
		}
		return localPath.startsWith(this.mirrorRoot + "/");
	}

	async rootPath(): Promise<string> {
		if (!this.rootCache) this.rootCache = await this.session.resolveRemotePath(this.settings.remoteRoot);
		return this.rootCache;
	}

	private async toRemote(local: string): Promise<string | null> {
		if (!this.inMirror(local)) return null;
		return posix.join(await this.rootPath(), this.relOfLocal(local));
	}

	private async toLocal(remote: string): Promise<string> {
		const rel = posix.relative(await this.rootPath(), remote);
		if (rel.startsWith("..") || posix.isAbsolute(rel)) throw new Error(`Refusing path outside the remote root: ${remote}`);
		return normalizePath(this.wholeVault ? rel : `${this.mirrorRoot}/${rel}`);
	}

	private list(csv: string): string[] {
		return csv
			.split(",")
			.map((s) => s.trim().toLowerCase())
			.filter(Boolean);
	}

	/** Connection settings with the passphrase resolved from Obsidian's secret storage. */
	sshSettings(): SshSettings {
		const id = this.settings.passphraseSecret;
		return { ...this.settings, passphrase: (id && this.app.secretStorage.getSecret(id)) || "" };
	}

	isIgnoredName(name: string): boolean {
		if (name.startsWith(".")) return true; // hidden files and folders are never synced
		return this.list(this.settings.ignoreNames).includes(name.toLowerCase());
	}

	get rules(): SyncRules {
		return { mode: this.settings.syncMode, folders: parseFolderList(this.settings.syncFolders) };
	}

	/** Path relative to the remote folder, for a path inside the mirror. */
	private relOfLocal(local: string): string {
		if (this.wholeVault) return local === "/" ? "" : local;
		return local === this.mirrorRoot ? "" : local.slice(this.mirrorRoot.length + 1);
	}

	/** Does this vault path (inside the mirror) take part in sync under the folder rules? */
	isLocalSynced(local: string): boolean {
		return this.inMirror(local) && isSynced(this.relOfLocal(local), this.rules);
	}

	/** For the explorer: path relative to the already-resolved remote root. */
	relOfRemote(remote: string): string {
		return this.rootCache ? posix.relative(this.rootCache, remote) : "";
	}

	/** Whether a remote folder or file is covered by sync (folders: whether anything below it can be). */
	isRelSynced(rel: string, isDir: boolean): boolean {
		return isDir ? mayContainSynced(rel, this.rules) : isSynced(rel, this.rules);
	}

	async openFolderPicker(): Promise<void> {
		await this.guard(async () => {
			const root = await this.rootPath();
			const picked = await new FolderPickerModal(this.app, this.session, root, this.settings.syncMode, this.rules.folders, (n) => this.isIgnoredName(n)).ask();
			if (!picked) return;
			this.settings.syncFolders = formatFolderList(picked);
			await this.saveSettings();
			new Notice(`Saved ${picked.length} folder${picked.length === 1 ? "" : "s"}.`);
		});
	}

	isWantedFile(name: string): boolean {
		const ext = name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
		return this.list(this.settings.extensions).includes(ext);
	}

	private pathHasIgnoredPart(local: string): boolean {
		return local.split("/").some((part) => part.startsWith(".") || this.isIgnoredName(part));
	}

	private async ensureLocalFolder(folder: string): Promise<void> {
		const parts = normalizePath(folder).split("/");
		let cur = "";
		for (const part of parts) {
			cur = cur ? `${cur}/${part}` : part;
			if (this.app.vault.getAbstractFileByPath(cur)) continue;
			try {
				await this.app.vault.createFolder(cur);
			} catch {
				/* created concurrently */
			}
		}
	}

	private async writeLocal(local: string, data: Buffer, mtimeMs: number): Promise<number> {
		await this.ensureLocalFolder(posix.dirname(local));
		const ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
		const existing = this.app.vault.getAbstractFileByPath(local);
		try {
			if (existing instanceof TFile) await this.app.vault.modifyBinary(existing, ab, { mtime: mtimeMs });
			else await this.app.vault.createBinary(local, ab, { mtime: mtimeMs });
		} catch {
			await this.app.vault.adapter.writeBinary(local, ab, { mtime: mtimeMs });
		}
		const st = await this.app.vault.adapter.stat(local);
		return st?.mtime ?? mtimeMs;
	}

	/* ---------------- pull (remote -> local) ---------------- */

	/** What to remember after a sync: remote mtime/size, local mtime, and a content hash for the next few seconds. */
	private syncPoint(st: { mtime: number; size: number }, remoteData: Buffer, lMtime: number): FileState {
		return { rMtime: st.mtime, rSize: st.size, lMtime, verify: { hash: hashOf(remoteData), at: Date.now() } };
	}

	/**
	 * Is the remote file exactly as we left it at the last sync? Mtime and size decide, except shortly after a
	 * sync, when an edit in the same second with the same length would not change either: then the content is
	 * read and compared with the saved hash. Once the window has passed and the content still matches, the hash
	 * is dropped, because any later edit gets a later mtime.
	 */
	private async remoteAsLeft(local: string, prev: FileState | undefined, st: { mtime: number; size: number }, remote: string): Promise<boolean> {
		if (!prev || prev.rMtime !== st.mtime || prev.rSize !== st.size) return false;
		if (!prev.verify) return true;
		const same = hashOf(await this.session.readFile(remote)) === prev.verify.hash;
		if (same && Date.now() - prev.verify.at > VERIFY_WINDOW_MS && this.state[local] === prev) {
			delete prev.verify;
			this.persistSoon();
		}
		return same;
	}

	async pullFile(remote: string, known?: RemoteEntry): Promise<PullResult> {
		const local = await this.toLocal(remote);
		return this.withLock(local, (waited) => this.pullFileInner(remote, waited ? undefined : known));
	}

	private async pullFileInner(remote: string, known?: RemoteEntry): Promise<PullResult> {
		const local = await this.toLocal(remote);
		if (!this.isLocalSynced(local)) return "skipped";
		const st = known ?? (await this.session.stat(remote));
		if (!st) throw new Error(`Remote file not found: ${remote}`);

		const prev = this.state[local];
		const file = this.app.vault.getAbstractFileByPath(local);
		const remoteUnchanged = await this.remoteAsLeft(local, prev, st, remote);

		if (file instanceof TFile && remoteUnchanged) {
			// Remote is as we left it. If it was edited locally while we were offline, queue a push.
			const onDisk = await this.app.vault.adapter.stat(local);
			if (onDisk && onDisk.mtime !== prev.lMtime && this.settings.pushOnSave) this.queuePush(local);
			return "unchanged";
		}

		const data = await this.session.readFile(remote);

		if (file instanceof TFile) {
			const onDisk = await this.app.vault.adapter.stat(local);
			const locallyChanged = !prev || onDisk?.mtime !== prev.lMtime;
			if (locallyChanged) {
				const localData = Buffer.from(await this.app.vault.readBinary(file));
				if (localData.equals(data)) {
					this.state[local] = this.syncPoint(st, data, onDisk?.mtime ?? file.stat.mtime);
					this.persistSoon();
					return "unchanged";
				}
				const outcome = await this.resolveConflict(local, "This file changed on the remote and also differs from your local copy.", localData, data);
				const r = await this.settle(local, st, data, outcome);
				return r === "skip" ? "skipped" : r === "remote" ? "downloaded" : "kept-local";
			}
		}

		const lMtime = await this.writeLocal(local, data, st.mtime * 1000);
		this.state[local] = this.syncPoint(st, data, lMtime);
		this.persistSoon();
		return "downloaded";
	}

	async pullAll(opts: { quiet?: boolean } = {}): Promise<void> {
		if (this.live) {
			if (!opts.quiet) new Notice("Sync is paused while the live remote mount is on.");
			return;
		}
		if (this.busy) {
			if (!opts.quiet) new Notice("A sync is already running");
			return;
		}
		this.busy = true;
		this.setStatus("busy", "pulling");
		try {
			const root = await this.rootPath();
			const rootStat = await this.session.stat(root);
			if (!rootStat?.isDir) throw new Error(`Remote folder not found: ${root}`);

			const rules = this.rules;
			if (rules.mode === "include" && !rules.folders.length) {
				new Notice("No folders are selected to sync. Choose folders in the plugin settings.", 6000);
				this.setStatus("ok");
				return;
			}
			const files = await collectSyncFiles(this.session, root, {
				rules,
				isIgnoredName: (n) => this.isIgnoredName(n),
				isWantedFile: (n) => this.isWantedFile(n),
			});

			const counts: Record<PullResult, number> = { downloaded: 0, unchanged: 0, "kept-local": 0, skipped: 0 };
			let failed = 0;
			await pool(files, 4, async (f) => {
				try {
					counts[await this.pullFile(f.path, f)]++;
				} catch (e) {
					failed++;
					console.error("[ssh-remote-vault] pull failed:", f.path, e);
				}
			});
			const queued = await this.queueLocalChanges(files);
			await this.persist();

			this.setStatus(failed ? "error" : "ok");
			const changed = counts.downloaded + counts["kept-local"] + queued;
			if (!opts.quiet || changed || failed) {
				new Notice(
					`Pull finished: ${counts.downloaded} downloaded, ${counts.unchanged} up to date` +
						(counts.skipped ? `, ${counts.skipped} skipped` : "") +
						(queued ? `, ${queued} to upload` : "") +
						(failed ? `, ${failed} failed (see console)` : ""),
					6000,
				);
			}
		} catch (e) {
			this.setStatus("error");
			if (!opts.quiet) new Notice("SSH Remote Vault: " + friendlyError(e), 8000);
			console.error("[ssh-remote-vault]", e);
		} finally {
			this.busy = false;
		}
	}

	/**
	 * Called after a successful pull, when we know exactly what the server has. Queues an upload for every
	 * mirrored file that exists only on this computer (for example created while Obsidian was closed) and
	 * retries uploads that failed earlier. Files that were synced before and later removed on the server
	 * have sync state, so they are left alone.
	 */
	private async queueLocalChanges(remoteFiles: RemoteEntry[]): Promise<number> {
		if (!this.settings.pushOnSave) return 0;
		const onServer = new Set(await Promise.all(remoteFiles.map((f) => this.toLocal(f.path))));
		let n = 0;
		for (const f of this.app.vault.getFiles()) {
			if (!this.inMirror(f.path) || this.state[f.path] || onServer.has(f.path)) continue;
			if (this.pathHasIgnoredPart(f.path) || !this.isLocalSynced(f.path) || !this.isWantedFile(f.name)) continue;
			this.queuePush(f.path);
			n++;
		}
		for (const p of [...this.pending]) this.queuePush(p);
		return n;
	}

	async refreshFile(file: TFile): Promise<void> {
		const remote = await this.toRemote(file.path);
		if (!remote) return;
		delete this.state[file.path];
		const r = await this.pullFile(remote);
		new Notice(r === "downloaded" ? `Re-downloaded ${file.name}` : `${file.name}: ${r}`);
	}

	/** Make sure the file is present locally (downloading if needed) and open it. */
	async openRemoteFile(remote: string): Promise<void> {
		await this.guard(async () => {
			const stat = await this.session.stat(remote);
			if (!stat) throw new Error("File no longer exists on the remote");
			if (!this.isLocalSynced(await this.toLocal(remote))) {
				new Notice("This file is in a folder that is not synced. Change the folder selection in the plugin settings to open it.", 7000);
				return;
			}
			await this.pullFile(remote, stat);
			const local = await this.toLocal(remote);
			const f = this.app.vault.getAbstractFileByPath(local);
			if (f instanceof TFile) await this.app.workspace.getLeaf(false).openFile(f);
		});
	}

	/* ---------------- push (local -> remote) ---------------- */

	private onLocalChange(local: string): void {
		if (this.live) return;
		if (!this.settings.pushOnSave || !this.inMirror(local) || this.pathHasIgnoredPart(local) || !this.isLocalSynced(local)) return;
		this.queuePush(local);
	}

	private queuePush(local: string): void {
		this.pending.add(local);
		const old = this.pushTimers.get(local);
		if (old) window.clearTimeout(old);
		this.pushTimers.set(
			local,
			window.setTimeout(() => {
				this.pushTimers.delete(local);
				void this.flush(local);
			}, 1500),
		);
	}

	private async flush(local: string): Promise<void> {
		this.setStatus("busy", "pushing");
		try {
			await this.pushFile(local);
			this.setStatus("ok");
		} catch (e) {
			this.setStatus("error");
			new Notice(`Could not push ${posix.basename(local)}: ${friendlyError(e)}\nIt will be retried by "Push pending local changes".`, 8000);
			console.error("[ssh-remote-vault]", e);
		}
	}

	async pushPending(): Promise<void> {
		if (!this.pending.size) return void new Notice("Nothing pending");
		let n = 0;
		for (const p of [...this.pending]) {
			await this.flush(p);
			if (!this.pending.has(p)) n++;
		}
		new Notice(`Pushed ${n} file(s)`);
	}

	async pushFile(local: string, opts: { force?: boolean } = {}): Promise<boolean> {
		return this.withLock(local, () => this.pushFileInner(local, opts));
	}

	/** The push itself. Callers that already hold the lock for this file (conflict handling) call this directly. */
	private async pushFileInner(local: string, opts: { force?: boolean } = {}): Promise<boolean> {
		const remote = await this.toRemote(local);
		const file = this.app.vault.getAbstractFileByPath(local);
		if (!remote || !(file instanceof TFile) || !this.isLocalSynced(local)) {
			this.pending.delete(local);
			return false;
		}

		const prev = this.state[local];
		const cur = await this.session.stat(remote);
		const asLeft = !opts.force && !!cur && (await this.remoteAsLeft(local, prev, cur, remote));
		if (asLeft && prev) {
			// Nothing to do if the file is exactly as we left it after the last sync. This also makes the echo of our
			// own downloads harmless, without ever swallowing a real edit (a real edit changes the local mtime).
			const nowOnDisk = await this.app.vault.adapter.stat(local);
			if (nowOnDisk && nowOnDisk.mtime === prev.lMtime) {
				this.pending.delete(local);
				return false;
			}
		}
		const data = Buffer.from(await this.app.vault.readBinary(file));

		if (cur && !opts.force) {
			if (!asLeft) {
				const remoteData = await this.session.readFile(remote);
				if (data.equals(remoteData)) {
					// Same content on both sides: nothing to merge, just remember the sync point.
					const onDisk = await this.app.vault.adapter.stat(local);
					this.state[local] = this.syncPoint(cur, remoteData, onDisk?.mtime ?? file.stat.mtime);
					this.pending.delete(local);
					this.persistSoon();
					return true;
				}
				const outcome = await this.resolveConflict(local, "The remote copy changed since the last sync (or already exists).", data, remoteData);
				const r = await this.settle(local, cur, remoteData, outcome);
				return r === "local" || r === "merged";
			}
		}

		await this.session.mkdirp(posix.dirname(remote));
		await this.session.writeFile(remote, data);
		const after = await this.session.stat(remote);
		const onDisk = await this.app.vault.adapter.stat(local);
		this.state[local] = this.syncPoint({ mtime: after?.mtime ?? 0, size: after?.size ?? data.length }, data, onDisk?.mtime ?? file.stat.mtime);
		this.pending.delete(local);
		this.persistSoon();
		return true;
	}

	/* ---------------- rename / delete propagation ---------------- */

	private async onRename(file: TAbstractFile, oldPath: string): Promise<void> {
		if (this.live) return;
		const inOld = this.inMirror(oldPath);
		const inNew = this.inMirror(file.path);
		if (!inOld && !inNew) return;

		// Re-key sync state (also covers folders: every child path starts with the old prefix)
		for (const key of Object.keys(this.state)) {
			if (key === oldPath || key.startsWith(oldPath + "/")) {
				this.state[file.path + key.slice(oldPath.length)] = this.state[key];
				delete this.state[key];
			}
		}
		this.persistSoon();

		const oldSynced = inOld && this.isLocalSynced(oldPath);
		const newSynced = inNew && this.isLocalSynced(file.path);
		if (inOld && inNew && !(oldSynced && newSynced)) {
			// Moved between a synced and a not-synced folder: a file entering a synced folder is uploaded,
			// anything else is left alone on the server.
			if (newSynced && file instanceof TFile) this.onLocalChange(file.path);
		} else if (inOld && inNew) {
			await this.guard(async () => {
				const from = (await this.toRemote(oldPath))!;
				const to = (await this.toRemote(file.path))!;
				if (await this.session.stat(from)) {
					await this.session.mkdirp(posix.dirname(to));
					await this.session.rename(from, to);
				}
			});
		} else if (inNew && file instanceof TFile) {
			this.onLocalChange(file.path); // moved into the mirror: upload
		}
	}

	private async onDelete(file: TAbstractFile): Promise<void> {
		if (this.live) return;
		if (!this.inMirror(file.path)) return;
		this.pending.delete(file.path);
		delete this.state[file.path];
		this.persistSoon();
		if (!this.settings.propagateDeletes || this.pathHasIgnoredPart(file.path) || !this.isLocalSynced(file.path)) return;
		await this.guard(async () => {
			const remote = (await this.toRemote(file.path))!;
			const st = await this.session.stat(remote);
			if (!st) return;
			if (st.isDir) await this.session.rmdir(remote).catch(() => undefined); // only succeeds when empty
			else await this.session.unlink(remote);
		});
	}

	/* ---------------- view ---------------- */

	async activateView(): Promise<void> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE)[0] ?? null;
		if (!leaf) {
			leaf = workspace.getLeftLeaf(false);
			await leaf?.setViewState({ type: VIEW_TYPE, active: true });
		}
		if (leaf) void workspace.revealLeaf(leaf);
	}
}

/* ----------------------------------------------------------------------------
 * Remote file explorer (lazy-loaded tree)
 * -------------------------------------------------------------------------- */
class RemoteExplorerView extends ItemView {
	constructor(leaf: WorkspaceLeaf, private plugin: SshRemotePlugin) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE;
	}
	getDisplayText(): string {
		return "Remote files";
	}
	getIcon(): string {
		return "server";
	}

	async onOpen(): Promise<void> {
		await this.render();
	}

	private async render(): Promise<void> {
		const el = this.contentEl;
		el.empty();
		el.addClass("ssh-remote-view");

		const bar = el.createDiv({ cls: "ssh-remote-toolbar" });
		const mk = (icon: string, label: string, fn: () => void) => {
			const b = bar.createDiv({ cls: "clickable-icon", attr: { "aria-label": label } });
			setIcon(b, icon);
			b.onclick = fn;
		};
		mk("refresh-cw", "Refresh tree", () => void this.render());
		mk("download", "Pull everything", () => void this.plugin.pullAll());
		mk("upload", "Push pending", () => void this.plugin.pushPending());

		const tree = el.createDiv({ cls: "nav-files-container" });
		await this.plugin.guard(async () => {
			const root = await this.plugin.rootPath();
			bar.createSpan({ cls: "ssh-remote-root", text: `${this.plugin.settings.host}:${root}` });
			await this.fill(tree, root);
		});
	}

	private async fill(container: HTMLElement, dir: string): Promise<void> {
		const entries = (await this.plugin.session.readdir(dir))
			.filter((e) => !this.plugin.isIgnoredName(e.name) && (e.isDir || this.plugin.isWantedFile(e.name)))
			.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));

		if (!entries.length) container.createDiv({ cls: "ssh-remote-empty", text: "(empty)" });

		for (const e of entries) {
			const synced = this.plugin.isRelSynced(this.plugin.relOfRemote(e.path), e.isDir);
			// Same markup as Obsidian's own file explorer (tree-item / nav-*), so themes style it the same way.
			if (e.isDir) {
				const folder = container.createDiv({ cls: "tree-item nav-folder is-collapsed" });
				const title = folder.createDiv({ cls: "tree-item-self nav-folder-title is-clickable mod-collapsible" });
				if (!synced) title.addClass("ssh-remote-unsynced");
				if (!synced) title.setAttr("aria-label", "Not synced");
				const arrow = title.createDiv({ cls: "tree-item-icon collapse-icon nav-folder-collapse-indicator is-collapsed" });
				setIcon(arrow, "right-triangle");
				title.createDiv({ cls: "tree-item-inner nav-folder-title-content", text: e.name });
				const children = folder.createDiv({ cls: "tree-item-children nav-folder-children" });
				let loaded = false;
				title.onclick = () => {
					const collapsed = !folder.hasClass("is-collapsed");
					folder.toggleClass("is-collapsed", collapsed);
					arrow.toggleClass("is-collapsed", collapsed);
					if (!loaded && !collapsed) {
						loaded = true;
						void this.plugin.guard(() => this.fill(children, e.path));
					}
				};
			} else {
				const file = container.createDiv({ cls: "tree-item nav-file" });
				const title = file.createDiv({ cls: "tree-item-self nav-file-title is-clickable" });
				if (!synced) title.addClass("ssh-remote-unsynced");
				if (!synced) title.setAttr("aria-label", "Not synced");
				title.createDiv({ cls: "tree-item-inner nav-file-title-content", text: e.name });
				title.onclick = () => void this.plugin.openRemoteFile(e.path);
			}
		}
	}
}

/* ----------------------------------------------------------------------------
 * Settings (declarative API, Obsidian 1.13+)
 * -------------------------------------------------------------------------- */
class SshSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: SshRemotePlugin) {
		super(app, plugin);
	}

	getControlValue(key: string): unknown {
		return (this.plugin.settings as unknown as Record<string, unknown>)[key];
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		(this.plugin.settings as unknown as Record<string, unknown>)[key] = typeof value === "string" && key !== "syncFolders" ? value.trim() : value;
		await this.plugin.saveSettings();
		if (key === "mirrorMode") {
			const old = this.plugin.mirrorRoot;
			if (value === "vault" && this.app.vault.getAbstractFileByPath(old)) {
				new Notice(`The old "${old}" folder is now part of the synced vault. Move it out or delete it, or anything you edit in it will be uploaded to the server as ${old}/...`, 12000);
			}
			this.update();
		}
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const s = this.plugin.settings;
		return [
			{
				type: "group",
				heading: "Getting started",
				items: [
					{
						name: "How to use",
						desc: "A short clip shows setup, browsing remote files, automatic upload, and resolving a conflict. Opens the guide on GitHub.",
						action: () => window.open(HELP_URL),
					},
				],
			},
			{
				type: "group",
				heading: "Connection",
				items: [
					{
						name: "Host",
						desc: "Hostname, IP address, or a host alias from your SSH config file.",
						control: { type: "text", key: "host", placeholder: "my-server" },
					},
					{
						name: "Port",
						desc: "Leave at 0 to use your SSH config file, or 22.",
						control: { type: "number", key: "port", min: 0, max: 65535, step: 1, defaultValue: 0 },
					},
					{
						name: "Username",
						desc: "Leave empty to use your SSH config file or your local user name.",
						control: { type: "text", key: "username" },
					},
					{
						name: "Private key path",
						desc: "Leave empty to use the identity file from your SSH config file, or the first default key in the .ssh folder of your home directory.",
						control: { type: "text", key: "privateKeyPath", placeholder: "~/.ssh/id_ed25519" },
					},
					{
						name: "Key passphrase",
						desc: "Only needed for an encrypted key. Stored in Obsidian's secret storage, not in the plugin's data file.",
						control: { type: "secret", key: "passphraseSecret" },
					},
					{
						name: "Use SSH agent",
						desc: "On macOS and Linux the agent is always tried when one is running, like ssh does. Turn this on to use the Windows OpenSSH agent.",
						control: { type: "toggle", key: "useAgent" },
					},
				],
			},
			{
				type: "group",
				heading: "Host key",
				items: [
					{
						name: s.hostFingerprint ? "Trusted host key" : "Host key not trusted yet",
						desc: s.hostFingerprint || "Press the button to review the server's fingerprint and trust it. Connections are refused if it ever changes.",
						action: () => void this.testConnection(),
					},
					{
						name: "Forget pinned host key",
						desc: "Use this after the server was reinstalled and its key legitimately changed.",
						visible: () => !!this.plugin.settings.hostFingerprint,
						action: () => {
							this.plugin.settings.hostFingerprint = "";
							this.plugin.session.disconnect();
							void this.plugin.saveSettings().then(() => this.update());
						},
					},
				],
			},
			{
				type: "group",
				heading: "Sync",
				items: [
					{
						name: "Remote folder",
						desc: "Folder on the remote machine that holds the notes. A leading tilde means the remote home directory.",
						control: { type: "text", key: "remoteRoot", placeholder: "~/notes" },
					},
					{
						name: "Where remote files go",
						desc: "Whole vault mirrors the remote folder 1:1 onto this vault, so notes already in this vault are uploaded to the server. Best with an empty vault. The vault's settings folder is never synced.",
						control: {
							type: "dropdown",
							key: "mirrorMode",
							options: { folder: "A separate folder in this vault", vault: "The whole vault" },
						},
					},
					{
						name: "Local mirror folder",
						desc: "Folder inside this vault where remote files are kept.",
						control: { type: "folder", key: "mirrorFolder" },
						visible: () => this.plugin.settings.mirrorMode !== "vault",
					},
					{
						name: "Which folders to sync",
						desc: "Applies to this computer only. Choose what happens to the folders listed below.",
						control: {
							type: "dropdown",
							key: "syncMode",
							options: { exclude: "Sync everything except the listed folders", include: "Sync only the listed folders" },
						},
					},
					{
						name: "Folders",
						desc: "One folder per line, relative to the remote folder, for example Projects or Work/Clients. A folder covers everything inside it.",
						control: { type: "textarea", key: "syncFolders", placeholder: "Private\nWork/Clients" },
					},
					{
						name: "Choose folders from the server",
						desc: "Browse the remote folder and tick folders instead of typing them. Needs a trusted host key.",
						action: () => void this.plugin.openFolderPicker(),
					},
					{
						name: "File extensions to sync",
						desc: "Comma-separated, without dots.",
						control: { type: "text", key: "extensions" },
					},
					{
						name: "Ignored names",
						desc: "Comma-separated folder or file names that are never synced. Hidden files and folders are always skipped.",
						control: { type: "text", key: "ignoreNames" },
					},
					{
						name: "Pull when Obsidian starts",
						desc: "Fetch changes made on the server, and upload notes created or edited while Obsidian was closed, as soon as Obsidian opens.",
						control: { type: "toggle", key: "pullOnStartup" },
					},
					{
						name: "Auto-pull interval",
						desc: "Minutes between automatic syncs with the server while Obsidian is open. 0 turns it off. Conflicts still ask you.",
						control: { type: "number", key: "autoPullMinutes", min: 0, max: 1440, step: 1, defaultValue: 0 },
					},
					{
						name: "Push on save",
						desc: "Upload local edits shortly after you stop typing.",
						control: { type: "toggle", key: "pushOnSave" },
					},
					{
						name: "Propagate deletes to the remote",
						desc: "Deleting a mirrored file here permanently deletes it on the remote. With this off, a deleted file comes back on the next pull.",
						control: { type: "toggle", key: "propagateDeletes" },
					},
				],
			},
			{
				type: "group",
				heading: "Experimental",
				items: [
					{
						name: "Live remote folder",
						desc: "Replaces the vault's file layer for the mirror folder so Obsidian and other plugins read and write the server directly, with no sync. Try it in a throwaway vault. Pauses sync while on. Only works with a separate mirror folder, not the whole vault.",
						control: { type: "toggle", key: "liveMount" },
					},
				],
			},
		];
	}

	private async testConnection(): Promise<void> {
		const s = this.plugin.settings;
		if (!s.host.trim()) return void new Notice("Enter a host first");
		try {
			if (!s.hostFingerprint) {
				const fp = await fetchHostFingerprint(this.plugin.sshSettings());
				const ok = await new ChoiceModal<"yes">(
					this.app,
					"Trust this host?",
					`Server: ${s.host}\nFingerprint: ${fp}\n\nCompare it with the output of this command run on the remote machine:\nssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`,
					[{ label: "Trust and pin", value: "yes", cta: true }],
				).ask();
				if (!ok) return;
				s.hostFingerprint = fp;
				await this.plugin.saveSettings();
				this.update();
			}
			this.plugin.session.disconnect();
			await this.plugin.session.connect();
			const root = await this.plugin.rootPath();
			const st = await this.plugin.session.stat(root);
			if (!st?.isDir) new Notice(`Connected, but ${root} is not a folder on the remote.`, 8000);
			else new Notice(`Connected. ${root} has ${(await this.plugin.session.readdir(root)).length} entries.`);
		} catch (e) {
			new Notice("Connection failed: " + friendlyError(e), 10000);
			console.error("[ssh-remote-vault]", e);
		}
	}
}
