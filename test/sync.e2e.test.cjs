// End-to-end: the REAL plugin code (src/main.ts) against a real SSH/SFTP server and a fake vault on disk.
// Answers: do changes made on the server reach the client, and do changes made on the client reach the server?
const Module = require("module");
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
	return request === "obsidian" ? require.resolve("./obsidian-stub.cjs") : origResolve.call(this, request, ...rest);
};
globalThis.window = globalThis;

const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");
const { startServer } = require("./server.cjs");
const { TFile, TAbstractFile, Notice } = require("./obsidian-stub.cjs");
const Plugin = require(process.argv[2]).default;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 8000, what = "condition") {
	const end = Date.now() + ms;
	while (Date.now() < end) { if (await cond()) return; await sleep(100); }
	throw new Error("timed out waiting for " + what);
}
let passed = 0, failed = 0;
async function scenario(name, fn) {
	try { await fn(); passed++; console.log("  ok    " + name); }
	catch (e) { failed++; console.log("  FAIL  " + name + "\n          " + (e && e.message ? e.message.split("\n").slice(0, 8).join("\n          ") : e)); }
}

(async () => {
	const srv = await startServer();
	const serverDir = path.join(srv.serverRoot, "vault");          // the "server" notes folder
	const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "fakevault-")); // the "client" vault
	fs.mkdirSync(serverDir, { recursive: true });
	const S = (rel) => path.join(serverDir, rel);                  // server-side file path
	// argv[3] === "vault": the remote folder maps 1:1 onto the whole vault instead of a "Remote" subfolder.
	const WHOLE = process.argv[3] === "vault";
	const P = WHOLE ? "" : "Remote/";                              // vault path prefix of mirrored files
	const C = (rel) => path.join(vaultDir, P, rel);                // client-side file path
	const putServer = (rel, data, secsAhead = 0) => { fs.mkdirSync(path.dirname(S(rel)), { recursive: true }); fs.writeFileSync(S(rel), data); const t = Date.now() / 1000 + secsAhead; fs.utimesSync(S(rel), t, t); };
	const text = (f) => fs.readFileSync(f, "utf8");

	// ---- fake Obsidian vault on disk ----
	const handlers = {};
	const abs = (p) => path.join(vaultDir, p);
	const write = (p, ab, mtime) => { fs.mkdirSync(path.dirname(abs(p)), { recursive: true }); fs.writeFileSync(abs(p), Buffer.from(ab)); if (mtime) fs.utimesSync(abs(p), mtime / 1000, mtime / 1000); };
	const mk = (p) => { const f = new TFile(p); const st = fs.statSync(abs(p)); f.stat = { ctime: Math.round(st.ctimeMs), mtime: Math.round(st.mtimeMs), size: st.size }; return f; };
	const vault = {
		configDir: ".obsidian",
		adapter: {
			async stat(p) { try { const st = fs.statSync(abs(p)); return { type: st.isDirectory() ? "folder" : "file", mtime: Math.round(st.mtimeMs), ctime: Math.round(st.ctimeMs), size: st.size }; } catch { return null; } },
			async writeBinary(p, ab, o) { write(p, ab, o && o.mtime); },
		},
		getAbstractFileByPath(p) { if (!fs.existsSync(abs(p))) return null; return fs.statSync(abs(p)).isDirectory() ? new TAbstractFile(p) : mk(p); },
		async createFolder(p) { fs.mkdirSync(abs(p), { recursive: true }); },
		async createBinary(p, ab, o) { write(p, ab, o && o.mtime); return mk(p); },
		async modifyBinary(f, ab, o) { write(f.path, ab, o && o.mtime); },
		async readBinary(f) { const b = fs.readFileSync(abs(f.path)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); },
		getFiles() { const out = []; const walk = (d, rel) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const r = rel ? rel + "/" + e.name : e.name; if (e.isDirectory()) walk(path.join(d, e.name), r); else out.push(mk(r)); } }; walk(vaultDir, ""); return out; },
		on(name, cb) { (handlers[name] ||= []).push(cb); return { name, cb }; },
	};
	const emit = (name, ...a) => (handlers[name] || []).forEach((h) => h(...a));
	const app = { vault, workspace: { onLayoutReady: (cb) => cb(), on: () => ({}), getActiveFile: () => null }, secretStorage: { getSecret: () => null } };

	// ---- helpers that act like the user ----
	const clientEdit = (rel, data) => { fs.mkdirSync(path.dirname(C(rel)), { recursive: true }); const existed = fs.existsSync(C(rel)); fs.writeFileSync(C(rel), data); emit(existed ? "modify" : "create", mk(P + rel)); };
	const modals = [];
	let nextOutcome = null;
	globalThis.__modalHook = (m) => {
		modals.push({ at: Date.now() % 100000, reason: m.input && m.input.reason, path: m.input && m.input.path, local: m.input && m.input.localText, remote: m.input && m.input.remoteText });
		if ("outcome" in m) m.outcome = nextOutcome || { kind: "skip" };
		else if ("picked" in m) m.picked = nextOutcome ? nextOutcome.kind : "skip";
	};

	// ---- start the plugin ----
	putServer("hello.md", "# hello\n");
	putServer("Private/secret.md", "secret v1");
	putServer("Work/plan.md", "plan v1");
	if (WHOLE) {
		fs.mkdirSync(path.join(vaultDir, ".obsidian"), { recursive: true });
		fs.writeFileSync(path.join(vaultDir, ".obsidian", "app.json"), "{}");
		fs.writeFileSync(path.join(vaultDir, "already-here.md"), "note that was in the vault first");
	}
	const plugin = new Plugin(app, { id: "ssh-remote-vault" });
	plugin._data = { settings: { host: "127.0.0.1", port: srv.settings.port, username: "tester", privateKeyPath: srv.keyFile, hostFingerprint: srv.fingerprint, remoteRoot: "/vault", mirrorFolder: "Remote", mirrorMode: WHOLE ? "vault" : "folder", pushOnSave: true } };
	await plugin.onload();
	console.log("settings after load: autoPullMinutes=%s pullOnStartup=%s\n", plugin.settings.autoPullMinutes, plugin.settings.pullOnStartup);

	await scenario("SERVER -> CLIENT: starting Obsidian brings the server's notes down on its own", async () => {
		await waitFor(() => fs.existsSync(C("hello.md")) && fs.existsSync(C("Work/plan.md")), 6000, "startup pull to download files");
		assert.strictEqual(text(C("hello.md")), "# hello\n");
	});
	// make sure the initial state is synced regardless of the previous scenario's outcome
	await plugin.pullAll({ quiet: true });

	await scenario("SERVER -> CLIENT: a note edited on the server arrives after a pull", async () => {
		putServer("Work/plan.md", "plan v2 edited on the server", 10);
		await plugin.pullAll({ quiet: true });
		assert.strictEqual(text(C("Work/plan.md")), "plan v2 edited on the server");
	});

	await scenario("SERVER -> CLIENT: a new note created on the server arrives after a pull", async () => {
		putServer("Work/new-on-server.md", "brand new", 10);
		await plugin.pullAll({ quiet: true });
		assert.strictEqual(text(C("Work/new-on-server.md")), "brand new");
	});

	await scenario("CLIENT -> SERVER: a note edited on the client reaches the server by itself", async () => {
		clientEdit("hello.md", "# hello\nedited on the client\n");
		await waitFor(() => text(S("hello.md")) === "# hello\nedited on the client\n", 6000, "automatic push");
	});

	await scenario("CLIENT -> SERVER: a new note (in a new folder) created on the client reaches the server", async () => {
		clientEdit("Ideas/fresh.md", "fresh idea");
		await waitFor(() => fs.existsSync(S("Ideas/fresh.md")) && text(S("Ideas/fresh.md")) === "fresh idea", 6000, "push of new file");
	});

	await scenario("CLIENT -> SERVER: renaming a note on the client renames it on the server", async () => {
		fs.renameSync(C("Ideas/fresh.md"), C("Ideas/renamed.md"));
		emit("rename", mk(P + "Ideas/renamed.md"), P + "Ideas/fresh.md");
		await waitFor(() => fs.existsSync(S("Ideas/renamed.md")) && !fs.existsSync(S("Ideas/fresh.md")), 6000, "remote rename");
	});

	await scenario("CLIENT -> SERVER: a note edited while Obsidian was closed is uploaded at the next sync", async () => {
		fs.writeFileSync(C("hello.md"), "# hello\nedited while closed\n"); // no event: the plugin was not running
		await plugin.pullAll({ quiet: true });
		await waitFor(() => text(S("hello.md")) === "# hello\nedited while closed\n", 6000, "catch-up push");
	});

	await scenario("CLIENT -> SERVER: a NEW note created while Obsidian was closed is uploaded at the next sync", async () => {
		fs.mkdirSync(path.dirname(C("Offline/made-offline.md")), { recursive: true });
		fs.writeFileSync(C("Offline/made-offline.md"), "written offline"); // no event, never seen by the plugin
		await plugin.pullAll({ quiet: true });
		await waitFor(() => fs.existsSync(S("Offline/made-offline.md")) && text(S("Offline/made-offline.md")) === "written offline", 6000, "upload of offline-created file");
	});

	await scenario("BOTH SIDES edited the same note: the compare window opens and the merged text lands on both", async () => {
		putServer("Work/plan.md", "line A\nserver change\n", 20);
		clientEdit("Work/plan.md", "line A\nclient change\n");
		const before = modals.length;
		nextOutcome = { kind: "merged", text: "line A\nserver change\nclient change\n" };
		await plugin.pullAll({ quiet: true });
		assert.ok(modals.length > before, "the compare window never opened");
		await sleep(2500); // let the queued upload timer fire as well: it must not open a second window
		const opened = modals.slice(before).filter((w) => w.path === P + "Work/plan.md");
		assert.strictEqual(opened.length, 1, "expected exactly ONE compare window, got " + opened.length + ": " + JSON.stringify(opened));
		const m = opened[0];
		assert.strictEqual(m.remote, "line A\nserver change\n"); assert.strictEqual(m.local, "line A\nclient change\n");
		await waitFor(() => text(S("Work/plan.md")) === "line A\nserver change\nclient change\n", 6000, "merged text on server");
		assert.strictEqual(text(C("Work/plan.md")), "line A\nserver change\nclient change\n");
	});

	await scenario("BOTH SIDES edited, user picks 'use remote': client ends up with the server's text, server unchanged", async () => {
		await sleep(2200); // let any queued push from the previous scenario drain
		putServer("hello.md", "server wins", 30);
		clientEdit("hello.md", "client loses");
		nextOutcome = { kind: "remote" };
		await plugin.pullAll({ quiet: true });
		await sleep(2200);
		assert.strictEqual(text(C("hello.md")), "server wins"); assert.strictEqual(text(S("hello.md")), "server wins");
	});

	await scenario("DELETES: deleting on either side does NOT delete on the other side (default)", async () => {
		fs.rmSync(C("Work/new-on-server.md")); emit("delete", new TFile(P + "Work/new-on-server.md"));
		await sleep(500);
		assert.ok(fs.existsSync(S("Work/new-on-server.md")), "client delete must not remove the server file by default");
		fs.rmSync(S("Ideas/renamed.md"));
		await plugin.pullAll({ quiet: true });
		assert.ok(fs.existsSync(C("Ideas/renamed.md")), "server delete must not remove the client file");
	});

	await scenario("DELETES: with 'Propagate deletes' on, deleting on the client deletes on the server", async () => {
		plugin.settings.propagateDeletes = true;
		fs.rmSync(C("Work/new-on-server.md")) ; // already gone locally; recreate then delete to emit a clean event
		fs.writeFileSync(C("Work/gone.md"), "x"); putServer("Work/gone.md", "x");
		fs.rmSync(C("Work/gone.md")); emit("delete", new TFile(P + "Work/gone.md"));
		await waitFor(() => !fs.existsSync(S("Work/gone.md")), 6000, "propagated delete");
		plugin.settings.propagateDeletes = false;
	});

	await scenario("FOLDER SELECTION: an excluded folder neither pulls nor pushes", async () => {
		plugin.settings.syncMode = "exclude"; plugin.settings.syncFolders = "Private";
		putServer("Private/secret.md", "secret v2", 40);
		await plugin.pullAll({ quiet: true });
		assert.ok(!fs.existsSync(C("Private/secret.md")) || text(C("Private/secret.md")) !== "secret v2", "excluded server change must not be pulled");
		fs.mkdirSync(path.dirname(C("Private/local-only.md")), { recursive: true });
		clientEdit("Private/local-only.md", "stay here");
		await sleep(2500);
		assert.ok(!fs.existsSync(S("Private/local-only.md")), "excluded client file must not be pushed");
		plugin.settings.syncFolders = "";
	});

	// Remote mtimes have whole-second resolution: a same-length server edit in the same second as our upload
	// used to look unchanged and was then overwritten by the next local edit.
	const sameSecondServerEdit = (rel, data) => {
		const st = plugin.state[P + rel];
		assert.ok(st, "file must have been synced first");
		assert.strictEqual(Buffer.byteLength(data), st.rSize, "test edit must keep the length");
		fs.writeFileSync(S(rel), data);
		fs.utimesSync(S(rel), st.rMtime, st.rMtime);
	};

	await scenario("SAME-SECOND SERVER EDIT right after an upload: the next local edit opens the compare window instead of overwriting", async () => {
		clientEdit("Work/date.md", "meeting 12 March\nagenda\n");
		await waitFor(() => fs.existsSync(S("Work/date.md")) && text(S("Work/date.md")) === "meeting 12 March\nagenda\n", 6000, "first upload");
		await waitFor(() => !plugin.pending.has(P + "Work/date.md"), 3000, "upload recorded");
		sameSecondServerEdit("Work/date.md", "meeting 26 March\nagenda\n");
		const before = modals.length;
		nextOutcome = { kind: "skip" };
		clientEdit("Work/date.md", "meeting 12 March\nagenda v2\n");
		await sleep(2500);
		nextOutcome = null;
		assert.ok(modals.length > before, "the compare window must open");
		assert.strictEqual(text(S("Work/date.md")), "meeting 26 March\nagenda\n", "the server edit must not be overwritten");
	});

	await scenario("SAME-SECOND SERVER EDIT right after an upload: a pull downloads it", async () => {
		clientEdit("Work/date2.md", "due 12 March\n");
		await waitFor(() => fs.existsSync(S("Work/date2.md")) && text(S("Work/date2.md")) === "due 12 March\n", 6000, "first upload");
		await waitFor(() => !plugin.pending.has(P + "Work/date2.md"), 3000, "upload recorded");
		sameSecondServerEdit("Work/date2.md", "due 26 March\n");
		await plugin.pullAll({ quiet: true });
		assert.strictEqual(text(C("Work/date2.md")), "due 26 March\n");
	});

	await scenario("SYNC STATE: the content hash is dropped once the check window has passed", async () => {
		await sleep(3200);
		await plugin.pullAll({ quiet: true });
		assert.ok(!plugin.state[P + "Work/date2.md"].verify, "verify hash should be gone after the window");
	});

	if (WHOLE) {
		await scenario("WHOLE VAULT: server notes land at the vault's top level, not in a subfolder", async () => {
			assert.ok(fs.existsSync(path.join(vaultDir, "hello.md")), "hello.md at vault root");
			assert.ok(!fs.existsSync(path.join(vaultDir, "Remote")), "no Remote folder is created");
		});
		await scenario("WHOLE VAULT: a note that was already in the vault is uploaded", async () => {
			await plugin.pullAll({ quiet: true });
			await waitFor(() => fs.existsSync(S("already-here.md")), 6000, "upload of pre-existing note");
		});
		await scenario("WHOLE VAULT: the vault's .obsidian settings folder is never uploaded", async () => {
			emit("modify", mk(".obsidian/app.json"));
			await plugin.pullAll({ quiet: true });
			await sleep(2500);
			assert.ok(!fs.existsSync(S(".obsidian")), ".obsidian must stay local");
		});
	}

	plugin.settings.autoPullMinutes = 0; plugin.applyInterval();
	console.log(`\n${passed} passed, ${failed} failed`);
	process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("HARNESS ERROR:", e); process.exit(2); });
