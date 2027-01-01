import type { DataAdapter, DataWriteOptions, ListedFiles, Stat, Vault } from "obsidian";
import { posix } from "path";
import type { RemoteEntry, SftpSession } from "./sftp";

/** Counters that show how chatty the vault is towards the server. */
export interface AdapterMetrics {
	list: number;
	stat: number;
	statFromCache: number;
	read: number;
	write: number;
	other: number;
}

/** Method names this overlay takes over. Everything else falls through to the real adapter. */
const OVERLAID = [
	"exists",
	"stat",
	"list",
	"read",
	"readBinary",
	"write",
	"writeBinary",
	"append",
	"appendBinary",
	"process",
	"getResourcePath",
	"mkdir",
	"trashSystem",
	"trashLocal",
	"rmdir",
	"remove",
	"rename",
	"copy",
] as const;

const CACHE_DIR = ".ssh-remote-cache";

const toArrayBuffer = (b: Buffer): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

/**
 * Routes every adapter call for paths under `prefix` to the SSH server and leaves all other paths to
 * the real (local) adapter. This is the "mount" idea: one folder of the vault is the remote folder.
 */
export class RemoteOverlayAdapter implements DataAdapter {
	readonly metrics: AdapterMetrics = { list: 0, stat: 0, statFromCache: 0, read: 0, write: 0, other: 0 };
	/** Paths the index is currently registering: they report as missing and ignore writes. */
	readonly registering = new Set<string>();

	private statCache = new Map<string, { at: number; entry: RemoteEntry | null }>();
	private listCache = new Map<string, { at: number; entries: RemoteEntry[] }>();
	private cached = new Map<string, string>(); // remote path -> "mtime:size" of the local resource copy
	private fetching = new Map<string, Promise<void>>();

	constructor(
		private base: DataAdapter,
		private session: SftpSession,
		private prefix: string,
		private root: () => Promise<string>,
		private visible: (e: RemoteEntry) => boolean = () => true,
		private ttlMs = 5000,
	) {}

	/* ---------- routing helpers ---------- */

	isRemote(p: string): boolean {
		return p === this.prefix || p.startsWith(this.prefix + "/");
	}

	private async toRemote(p: string): Promise<string> {
		const root = await this.root();
		return p === this.prefix ? root : posix.join(root, p.slice(this.prefix.length + 1));
	}

	private fresh(at: number): boolean {
		return Date.now() - at < this.ttlMs;
	}

	private forget(remote: string): void {
		this.statCache.delete(remote);
		this.listCache.delete(posix.dirname(remote));
		this.listCache.delete(remote);
	}

	private async remoteStat(remote: string): Promise<RemoteEntry | null> {
		const c = this.statCache.get(remote);
		if (c && this.fresh(c.at)) {
			this.metrics.statFromCache++;
			return c.entry;
		}
		const parent = this.listCache.get(posix.dirname(remote));
		if (parent && this.fresh(parent.at)) {
			this.metrics.statFromCache++;
			return parent.entries.find((e) => e.path === remote) ?? null;
		}
		this.metrics.stat++;
		const entry = await this.session.stat(remote);
		this.statCache.set(remote, { at: Date.now(), entry });
		return entry;
	}

	private async remoteList(remote: string): Promise<RemoteEntry[]> {
		const c = this.listCache.get(remote);
		if (c && this.fresh(c.at)) return c.entries;
		this.metrics.list++;
		const entries = (await this.session.readdir(remote)).filter((e) => !e.name.startsWith(".") && this.visible(e));
		this.listCache.set(remote, { at: Date.now(), entries });
		return entries;
	}

	/* ---------- DataAdapter ---------- */

	getName(): string {
		return this.base.getName();
	}

	async exists(p: string, sensitive?: boolean): Promise<boolean> {
		if (!this.isRemote(p)) return this.base.exists(p, sensitive);
		if (this.registering.has(p)) return false;
		return (await this.remoteStat(await this.toRemote(p))) !== null;
	}

	async stat(p: string): Promise<Stat | null> {
		if (!this.isRemote(p)) return this.base.stat(p);
		const e = await this.remoteStat(await this.toRemote(p));
		if (!e) return null;
		const t = e.mtime * 1000;
		return { type: e.isDir ? "folder" : "file", ctime: t, mtime: t, size: e.size };
	}

	async list(p: string): Promise<ListedFiles> {
		if (!this.isRemote(p)) {
			const res = await this.base.list(p);
			// make the mount folder show up in its parent's listing
			const parent = posix.dirname(this.prefix) === "." ? "" : posix.dirname(this.prefix);
			if ((p === "/" ? "" : p) === parent && !res.folders.includes(this.prefix)) res.folders.push(this.prefix);
			return res;
		}
		const remote = await this.toRemote(p);
		const entries = await this.remoteList(remote);
		const out: ListedFiles = { files: [], folders: [] };
		for (const e of entries) (e.isDir ? out.folders : out.files).push(posix.join(p, e.name));
		return out;
	}

	async read(p: string): Promise<string> {
		if (!this.isRemote(p)) return this.base.read(p);
		this.metrics.read++;
		return (await this.session.readFile(await this.toRemote(p))).toString("utf8");
	}

	async readBinary(p: string): Promise<ArrayBuffer> {
		if (!this.isRemote(p)) return this.base.readBinary(p);
		this.metrics.read++;
		return toArrayBuffer(await this.session.readFile(await this.toRemote(p)));
	}

	private async putRemote(p: string, data: Buffer): Promise<void> {
		if (this.registering.has(p)) return; // registering an existing remote file: never upload
		const remote = await this.toRemote(p);
		this.metrics.write++;
		await this.session.mkdirp(posix.dirname(remote));
		await this.session.writeFile(remote, data);
		this.forget(remote);
	}

	async write(p: string, data: string, options?: DataWriteOptions): Promise<void> {
		if (!this.isRemote(p)) return this.base.write(p, data, options);
		await this.putRemote(p, Buffer.from(data, "utf8"));
	}

	async writeBinary(p: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<void> {
		if (!this.isRemote(p)) return this.base.writeBinary(p, data, options);
		await this.putRemote(p, Buffer.from(data));
	}

	async append(p: string, data: string, options?: DataWriteOptions): Promise<void> {
		if (!this.isRemote(p)) return this.base.append(p, data, options);
		const cur = (await this.exists(p)) ? await this.read(p) : "";
		await this.write(p, cur + data, options);
	}

	async appendBinary(p: string, data: ArrayBuffer, options?: DataWriteOptions): Promise<void> {
		if (!this.isRemote(p)) return this.base.appendBinary(p, data, options);
		const cur = (await this.exists(p)) ? Buffer.from(await this.readBinary(p)) : Buffer.alloc(0);
		await this.putRemote(p, Buffer.concat([cur, Buffer.from(data)]));
	}

	async process(p: string, fn: (data: string) => string, options?: DataWriteOptions): Promise<string> {
		if (!this.isRemote(p)) return this.base.process(p, fn, options);
		const next = fn(await this.read(p));
		await this.write(p, next, options);
		return next;
	}

	async mkdir(p: string): Promise<void> {
		if (!this.isRemote(p)) return this.base.mkdir(p);
		this.metrics.other++;
		const remote = await this.toRemote(p);
		await this.session.mkdirp(remote);
		this.forget(remote);
	}

	async remove(p: string): Promise<void> {
		if (!this.isRemote(p)) return this.base.remove(p);
		this.metrics.other++;
		const remote = await this.toRemote(p);
		await this.session.unlink(remote);
		this.forget(remote);
	}

	async rmdir(p: string, recursive: boolean): Promise<void> {
		if (!this.isRemote(p)) return this.base.rmdir(p, recursive);
		const remote = await this.toRemote(p);
		const rm = async (dir: string): Promise<void> => {
			if (recursive) {
				for (const e of await this.session.readdir(dir)) {
					if (e.isDir) await rm(e.path);
					else await this.session.unlink(e.path);
				}
			}
			await this.session.rmdir(dir);
		};
		this.metrics.other++;
		await rm(remote);
		this.listCache.clear();
		this.statCache.clear();
	}

	trashSystem(p: string): Promise<boolean> {
		// There is no system trash on the server; reporting false makes the app fall back to trashLocal.
		return this.isRemote(p) ? Promise.resolve(false) : this.base.trashSystem(p);
	}

	/** Remote "trash" is a hidden .trash folder inside the remote root, so nothing is destroyed by accident. */
	async trashLocal(p: string): Promise<void> {
		if (!this.isRemote(p)) return this.base.trashLocal(p);
		const root = await this.root();
		const remote = await this.toRemote(p);
		let dest = posix.join(root, ".trash", posix.relative(root, remote));
		if (await this.session.stat(dest)) dest += `.${Date.now()}`;
		await this.session.mkdirp(posix.dirname(dest));
		await this.session.rename(remote, dest);
		this.listCache.clear();
		this.statCache.clear();
	}

	async rename(a: string, b: string): Promise<void> {
		const ra = this.isRemote(a);
		const rb = this.isRemote(b);
		if (!ra && !rb) return this.base.rename(a, b);
		this.metrics.other++;
		if (ra && rb) {
			const [from, to] = [await this.toRemote(a), await this.toRemote(b)];
			await this.session.mkdirp(posix.dirname(to));
			await this.session.rename(from, to);
			this.listCache.clear();
			this.statCache.clear();
			return;
		}
		await this.copy(a, b);
		await this.remove(a);
	}

	async copy(a: string, b: string): Promise<void> {
		const ra = this.isRemote(a);
		const rb = this.isRemote(b);
		if (!ra && !rb) return this.base.copy(a, b);
		const src = await this.stat(a);
		if (src?.type === "folder") throw new Error("Copying or moving folders across the remote mount boundary is not supported");
		const data = await this.readBinary(a);
		await this.writeBinary(b, data);
	}

	/* ---------- resource URLs (images, PDFs) ---------- */

	private cachePath(p: string): string {
		return `${CACHE_DIR}/${p}`;
	}

	/**
	 * getResourcePath is synchronous but a remote file is not local yet. We hand back the URL of a local
	 * cache copy and start the download, so the first render of an embed can miss and the next one works.
	 */
	getResourcePath(p: string): string {
		if (!this.isRemote(p)) return this.base.getResourcePath(p);
		void this.ensureCached(p).catch(() => undefined);
		return this.base.getResourcePath(this.cachePath(p));
	}

	ensureCached(p: string): Promise<void> {
		const running = this.fetching.get(p);
		if (running) return running;
		const job = (async () => {
			const remote = await this.toRemote(p);
			const st = await this.remoteStat(remote);
			if (!st || st.isDir) return;
			const stamp = `${st.mtime}:${st.size}`;
			if (this.cached.get(p) === stamp) return;
			const cp = this.cachePath(p);
			await this.base.mkdir(posix.dirname(cp)).catch(() => undefined);
			await this.base.writeBinary(cp, toArrayBuffer(await this.session.readFile(remote)));
			this.cached.set(p, stamp);
		})().finally(() => this.fetching.delete(p));
		this.fetching.set(p, job);
		return job;
	}
}

/**
 * Replaces `vault.adapter` with a proxy: overlaid methods go to the overlay, everything else
 * (getBasePath, getFullPath, ...) is passed through to the original adapter. Returns the undo function.
 */
export function installOverlay(vault: Pick<Vault, "adapter">, overlay: RemoteOverlayAdapter): () => void {
	const original = vault.adapter;
	const names = new Set<string>(OVERLAID);
	const proxy = new Proxy(original, {
		get(target, prop) {
			if (typeof prop === "string" && names.has(prop)) {
				const fn = (overlay as unknown as Record<string, (...a: unknown[]) => unknown>)[prop];
				return fn.bind(overlay);
			}
			const v: unknown = Reflect.get(target, prop, target);
			// keep `constructor` intact so checks like `adapter.constructor.name` still see the real class
			return typeof v === "function" && prop !== "constructor" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
		},
	});
	vault.adapter = proxy;
	return () => {
		vault.adapter = original;
	};
}

/**
 * Makes a file that already exists on the server known to the vault index using only public API:
 * vault.create* calls adapter.exists (reported as missing) and adapter.write (ignored) for this path.
 */
export async function registerInIndex(
	vault: Pick<Vault, "create" | "createBinary">,
	overlay: RemoteOverlayAdapter,
	path: string,
	asText: boolean,
): Promise<void> {
	overlay.registering.add(path);
	try {
		if (asText) await vault.create(path, await overlay.read(path));
		else await vault.createBinary(path, await overlay.readBinary(path));
	} finally {
		overlay.registering.delete(path);
	}
}
