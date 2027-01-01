// Runs the live-mount probe against a fake Obsidian whose vault behaves the way we ASSUME the real one does.
// It checks the probe's own logic (so a bug in it cannot produce a false FAIL on a real vault).
// Make require("obsidian") resolve to the shared stub, and give Node a window like the app has.
const Module = require("module");
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
	return request === "obsidian" ? require.resolve("./obsidian-stub.cjs") : origResolve.call(this, request, ...rest);
};
globalThis.window = globalThis;

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { startServer } = require("./server.cjs");
const { TFile } = require("./obsidian-stub.cjs");
const { runProbe } = require(process.argv[2]);
const { RemoteOverlayAdapter, installOverlay } = require(process.argv[3]);
const { SftpSession } = require(process.argv[4]);

class MemAdapter {
	constructor() { this.files = new Map(); this.dirs = new Set([""]); }
	getName() { return "mem"; }
	async exists(p) { return this.files.has(p) || this.dirs.has(p); }
	async stat() { return null; }
	async list(p) { return { files: [], folders: [] }; }
	getResourcePath(p) { return "app://local/" + p; }
	async mkdir(p) { this.dirs.add(p); }
	async writeBinary(p, d) { this.files.set(p, Buffer.from(d)); }
}

(async () => {
	const srv = await startServer();
	const sroot = path.join(srv.serverRoot, "vault");
	fs.mkdirSync(sroot, { recursive: true });
	fs.writeFileSync(path.join(sroot, "existing.md"), "# existing note\n");

	const session = new SftpSession(() => srv.settings);
	await session.connect();
	const base = new MemAdapter();
	const overlay = new RemoteOverlayAdapter(base, session, "Remote", async () => "/vault");
	const vault = { adapter: base, index: new Map(), handlers: [] };
	installOverlay(vault, overlay);
	const emit = (name, f) => vault.handlers.filter((h) => h.name === name).forEach((h) => h.cb(f));
	Object.assign(vault, {
		getAbstractFileByPath: (p) => vault.index.get(p) ?? null,
		async create(p, data) { if (vault.index.has(p) || (await vault.adapter.exists(p))) throw new Error("File already exists."); await vault.adapter.write(p, data); const f = new TFile(p); f.created = Date.now(); vault.index.set(p, f); return f; },
		async createBinary(p, d) { return vault.create(p, Buffer.from(d).toString()); },
		async modify(f, data) { await vault.adapter.write(f.path, data); emit("modify", f); },
		read: (f) => vault.adapter.read(f.path),
		cachedRead: (f) => vault.adapter.read(f.path),
		on(name, cb) { const h = { name, cb }; vault.handlers.push(h); return h; },
		offref(h) { vault.handlers.splice(vault.handlers.indexOf(h), 1); },
	});
	const app = {
		vault,
		metadataCache: { getFileCache: (f) => (Date.now() - f.created > 300 ? { links: [{}], tags: [{}] } : null) },
		fileManager: {
			async renameFile(f, np) { await vault.adapter.rename(f.path, np); vault.index.delete(f.path); f.path = np; vault.index.set(np, f); },
			async trashFile(f) { if (!(await vault.adapter.trashSystem(f.path))) await vault.adapter.trashLocal(f.path); vault.index.delete(f.path); },
		},
	};
	// the fake adapter needs list() to report the existing remote file, like a real mount would
	const rows = await runProbe({ app, overlay, session, mount: "Remote", remoteRoot: "/vault" });
	for (const r of rows) console.log(`  ${r.status.padEnd(4)} ${r.name}${r.detail ? "\n         " + r.detail : ""}`);

	const fails = rows.filter((r) => r.status === "FAIL");
	assert.deepStrictEqual(fails, [], "unexpected failures: " + JSON.stringify(fails));
	const watch = rows.find((r) => r.name === "Vault notices server-side edits live");
	assert.strictEqual(watch.status, "INFO", "without a watcher this must be reported as NOT noticed");
	assert.match(watch.detail, /NO\./);
	assert.ok(rows.filter((r) => r.status === "PASS").length >= 7);
	assert.strictEqual(fs.readdirSync(sroot).filter((f) => f.startsWith("_probe-")).length, 0, "probe left files behind");
	assert.ok(fs.existsSync(path.join(sroot, "existing.md")), "probe must never delete a pre-existing file");
	console.log("\nprobe logic ok: all steps pass, missing watcher reported as NO, no leftovers, existing file intact");
	session.disconnect(); srv.close(); process.exit(0);
})().catch((e) => { console.error("FAILED:", e); process.exit(1); });
