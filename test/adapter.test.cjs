// Tests the remote overlay adapter against the in-process SFTP server.
// The "local adapter" and "vault" are small fakes that model the documented DataAdapter contract.
// What they CANNOT prove is how the real Obsidian app reacts: see the probe command for that.
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { startServer } = require("./server.cjs");
const { RemoteOverlayAdapter, installOverlay, registerInIndex } = require(process.argv[2]);
const { SftpSession } = require(process.argv[3]);

// ---------- fakes ----------
class MemAdapter {
	constructor() { this.files = new Map(); this.dirs = new Set(["", "Notes"]); this.files.set("Notes/local.md", Buffer.from("local note")); }
	getName() { return "mem"; }
	getBasePath() { return "/fake/vault"; }
	async exists(p) { return this.files.has(p) || this.dirs.has(p); }
	async stat(p) { return this.files.has(p) ? { type: "file", ctime: 1, mtime: 1, size: this.files.get(p).length } : this.dirs.has(p) ? { type: "folder", ctime: 1, mtime: 1, size: 0 } : null; }
	async list(p) {
		const pre = p === "" || p === "/" ? "" : p + "/";
		const files = [...this.files.keys()].filter((f) => f.startsWith(pre) && !f.slice(pre.length).includes("/"));
		const folders = [...this.dirs].filter((d) => d && d.startsWith(pre) && !d.slice(pre.length).includes("/") && d !== p);
		return { files, folders };
	}
	async read(p) { return this.files.get(p).toString("utf8"); }
	async readBinary(p) { const b = this.files.get(p); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); }
	async write(p, d) { this.files.set(p, Buffer.from(d, "utf8")); }
	async writeBinary(p, d) { this.files.set(p, Buffer.from(d)); }
	async append(p, d) { this.files.set(p, Buffer.concat([this.files.get(p) || Buffer.alloc(0), Buffer.from(d)])); }
	async appendBinary(p, d) { await this.append(p, Buffer.from(d)); }
	async process(p, fn) { const n = fn(await this.read(p)); await this.write(p, n); return n; }
	getResourcePath(p) { return "app://local/" + p; }
	async mkdir(p) { this.dirs.add(p); }
	async trashSystem() { return false; }
	async trashLocal(p) { this.files.delete(p); }
	async rmdir(p) { this.dirs.delete(p); }
	async remove(p) { this.files.delete(p); }
	async rename(a, b) { this.files.set(b, this.files.get(a)); this.files.delete(a); }
	async copy(a, b) { this.files.set(b, this.files.get(a)); }
}

// Models what we ASSUME vault.create does: refuse if the adapter says the file exists, else write via the adapter.
function makeVault(adapterRef) {
	const index = new Map();
	return {
		index,
		async create(p, data) {
			if (index.has(p) || (await adapterRef().exists(p))) throw new Error("File already exists.");
			await adapterRef().write(p, data); index.set(p, "text");
		},
		async createBinary(p, data) {
			if (index.has(p) || (await adapterRef().exists(p))) throw new Error("File already exists.");
			await adapterRef().writeBinary(p, data); index.set(p, "binary");
		},
	};
}

let passed = 0;
const ok = (n) => { passed++; console.log("  ok  " + n); };

(async () => {
	const srv = await startServer();
	const sroot = path.join(srv.serverRoot, "vault");
	fs.mkdirSync(path.join(sroot, "projects", "deep"), { recursive: true });
	fs.writeFileSync(path.join(sroot, "readme.md"), "# remote readme\n");
	fs.writeFileSync(path.join(sroot, "projects", "plan.md"), "plan v1");
	fs.writeFileSync(path.join(sroot, "projects", "deep", "x.md"), "deep");
	fs.writeFileSync(path.join(sroot, "pic.png"), Buffer.from([137, 80, 78, 71, 0, 1, 2, 3]));
	fs.writeFileSync(path.join(sroot, ".secret"), "hidden");
	fs.mkdirSync(path.join(sroot, ".git"));

	const session = new SftpSession(() => srv.settings);
	await session.connect();
	const base = new MemAdapter();
	const overlay = new RemoteOverlayAdapter(base, session, "Remote", async () => "/vault", undefined, 5000);
	const vaultObj = { adapter: base };
	const undo = installOverlay(vaultObj, overlay);
	const a = () => vaultObj.adapter;

	// 1. mount folder appears in the vault root listing, local files are untouched
	let root = await a().list("");
	assert.ok(root.folders.includes("Remote") && root.folders.includes("Notes"));
	assert.deepStrictEqual((await a().list("Notes")).files, ["Notes/local.md"]);
	assert.strictEqual(await a().read("Notes/local.md"), "local note");
	ok("mount folder shows in root listing; local files still served locally");

	// 2. listing remote: paths are vault-relative, hidden entries filtered
	const l = await a().list("Remote");
	assert.deepStrictEqual(l.files.sort(), ["Remote/pic.png", "Remote/readme.md"]);
	assert.deepStrictEqual(l.folders, ["Remote/projects"]);
	assert.deepStrictEqual((await a().list("Remote/projects")).files, ["Remote/projects/plan.md"]);
	ok("list() returns vault-relative remote paths, hides dotfiles and .git");

	// 3. stat / exists
	assert.strictEqual((await a().stat("Remote")).type, "folder");
	const st = await a().stat("Remote/readme.md");
	assert.strictEqual(st.type, "file"); assert.strictEqual(st.size, 16); assert.ok(st.mtime > 1e12);
	assert.strictEqual(await a().exists("Remote/nope.md"), false);
	assert.strictEqual(await a().exists("Remote/projects/plan.md"), true);
	ok("stat/exists: folder, file size and ms mtime, missing file");

	// 4. reads
	assert.strictEqual(await a().read("Remote/readme.md"), "# remote readme\n");
	assert.ok(Buffer.from(await a().readBinary("Remote/pic.png")).equals(Buffer.from([137, 80, 78, 71, 0, 1, 2, 3])));
	ok("read + readBinary");

	// 5. writes create parent folders on the server
	await a().write("Remote/new/dir/note.md", "héllo ✓");
	assert.strictEqual(fs.readFileSync(path.join(sroot, "new/dir/note.md"), "utf8"), "héllo ✓");
	await a().writeBinary("Remote/bin.dat", new Uint8Array([1, 2, 3]).buffer);
	assert.ok(fs.readFileSync(path.join(sroot, "bin.dat")).equals(Buffer.from([1, 2, 3])));
	ok("write/writeBinary land on the server, parents created");

	// 6. append and process
	await a().append("Remote/new/dir/note.md", " more");
	assert.strictEqual(await a().read("Remote/new/dir/note.md"), "héllo ✓ more");
	const out = await a().process("Remote/new/dir/note.md", (d) => d.toUpperCase());
	assert.strictEqual(out, "HÉLLO ✓ MORE");
	assert.strictEqual(fs.readFileSync(path.join(sroot, "new/dir/note.md"), "utf8"), "HÉLLO ✓ MORE");
	ok("append + process (read-modify-write)");

	// 7. stat cache: after a listing, stat of its children makes no server round trip
	await new Promise((r) => setTimeout(r, 10));
	overlay.listCache.clear(); overlay.statCache.clear();
	await a().list("Remote/projects");
	const before = overlay.metrics.stat;
	await a().stat("Remote/projects/plan.md");
	await a().exists("Remote/projects/deep");
	assert.strictEqual(overlay.metrics.stat, before);
	assert.ok(overlay.metrics.statFromCache >= 2);
	ok("stat served from the directory listing cache (no extra round trip)");

	// 8. cache invalidation on write
	await a().write("Remote/projects/plan.md", "plan v2 longer");
	assert.strictEqual((await a().stat("Remote/projects/plan.md")).size, 14);
	ok("write invalidates cached stat");

	// 9. rename / copy / remove within the mount
	await a().rename("Remote/projects/plan.md", "Remote/archive/plan-old.md");
	assert.strictEqual(await a().exists("Remote/projects/plan.md"), false);
	assert.strictEqual(await a().read("Remote/archive/plan-old.md"), "plan v2 longer");
	await a().copy("Remote/archive/plan-old.md", "Remote/archive/plan-copy.md");
	assert.strictEqual(await a().read("Remote/archive/plan-copy.md"), "plan v2 longer");
	await a().remove("Remote/archive/plan-copy.md");
	assert.strictEqual(await a().exists("Remote/archive/plan-copy.md"), false);
	ok("rename (creates parents) / copy / remove");

	// 10. trash moves to a hidden .trash instead of destroying
	assert.strictEqual(await a().trashSystem("Remote/archive/plan-old.md"), false);
	await a().trashLocal("Remote/archive/plan-old.md");
	assert.strictEqual(await a().exists("Remote/archive/plan-old.md"), false);
	assert.strictEqual(fs.readFileSync(path.join(sroot, ".trash/archive/plan-old.md"), "utf8"), "plan v2 longer");
	ok("trash goes to remote .trash, nothing is hard-deleted");

	// 11. recursive rmdir
	await a().rmdir("Remote/new", true);
	assert.strictEqual(fs.existsSync(path.join(sroot, "new")), false);
	ok("recursive rmdir");

	// 12. moves across the mount boundary, both ways
	await a().rename("Notes/local.md", "Remote/from-local.md");
	assert.strictEqual(fs.readFileSync(path.join(sroot, "from-local.md"), "utf8"), "local note");
	assert.strictEqual(base.files.has("Notes/local.md"), false);
	await a().rename("Remote/from-local.md", "Notes/back.md");
	assert.strictEqual(base.files.get("Notes/back.md").toString(), "local note");
	assert.strictEqual(fs.existsSync(path.join(sroot, "from-local.md")), false);
	await assert.rejects(a().rename("Remote/projects", "Notes/projects"), /not supported/);
	ok("file moves across the boundary work both ways; folder moves are refused clearly");

	// 13. registering an existing remote file in the index never writes to the server
	const vault = makeVault(a);
	const mtimeBefore = fs.statSync(path.join(sroot, "readme.md")).mtimeMs;
	const writesBefore = overlay.metrics.write;
	await registerInIndex(vault, overlay, "Remote/readme.md", true);
	assert.ok(vault.index.has("Remote/readme.md"));
	assert.strictEqual(overlay.metrics.write, writesBefore);
	assert.strictEqual(fs.statSync(path.join(sroot, "readme.md")).mtimeMs, mtimeBefore);
	assert.strictEqual(await a().exists("Remote/readme.md"), true);
	assert.strictEqual(overlay.registering.size, 0);
	await registerInIndex(vault, overlay, "Remote/pic.png", false);
	assert.ok(fs.readFileSync(path.join(sroot, "pic.png")).equals(Buffer.from([137, 80, 78, 71, 0, 1, 2, 3])));
	await assert.rejects(registerInIndex(vault, overlay, "Remote/readme.md", true), /already exists/);
	ok("registerInIndex: file known to the index, server copy untouched, flag cleaned up");

	// 14. resource URLs for images come from a local cache copy
	const url = a().getResourcePath("Remote/pic.png");
	assert.strictEqual(url, "app://local/.ssh-remote-cache/Remote/pic.png");
	await overlay.ensureCached("Remote/pic.png");
	assert.ok(base.files.get(".ssh-remote-cache/Remote/pic.png").equals(Buffer.from([137, 80, 78, 71, 0, 1, 2, 3])));
	assert.strictEqual(a().getResourcePath("Notes/local.md"), "app://local/Notes/local.md");
	ok("getResourcePath serves remote images through a local cache copy");

	// 15. proxy passes unknown members through and can be removed
	assert.strictEqual(a().getBasePath(), "/fake/vault");
	assert.strictEqual(a().getName(), "mem");
	undo();
	assert.strictEqual(vaultObj.adapter, base);
	ok("proxy passes getBasePath/getName through; uninstall restores the original adapter");

	// 16. how chatty is a cold "index everything" pass?
	const fresh = new RemoteOverlayAdapter(base, session, "Remote", async () => "/vault");
	const walk = async (dir) => { const { files, folders } = await fresh.list(dir); let n = files.length; for (const f of files) await fresh.stat(f); for (const d of folders) n += await walk(d); return n; };
	const nfiles = await walk("Remote");
	console.log(`      cold index of ${nfiles} files: ${fresh.metrics.list} list calls, ${fresh.metrics.stat} stat calls, ${fresh.metrics.statFromCache} stats from cache`);
	assert.strictEqual(fresh.metrics.stat, 0);
	ok("cold index pass costs one listing per folder and zero per-file stats");

	session.disconnect(); srv.close();
	console.log(`\n${passed} checks passed`);
	process.exit(0);
})().catch((e) => { console.error("\nFAILED:", e); process.exit(1); });
