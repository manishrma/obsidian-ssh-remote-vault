// Folder include/exclude rules: pure logic plus a real walk of a server tree.
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { startServer } = require("./server.cjs");
const R = require(process.argv[2]);
const { SftpSession } = require(process.argv[3]);

let passed = 0;
const ok = (n) => { passed++; console.log("  ok  " + n); };

// ---- parsing ----
assert.deepStrictEqual(R.parseFolderList("Projects\n /Work/Clients/ \n./Archive\r\nProjects\n\n..\n../x\n,Notes, Notes"), ["Archive", "Notes", "Projects", "Work/Clients"]);
assert.deepStrictEqual(R.parseFolderList("a\\b\\c"), ["a/b/c"]);
assert.deepStrictEqual(R.parseFolderList("   "), []);
ok("parseFolderList: trims, normalises slashes, dedupes, rejects paths that escape the root");

// ---- matching ----
const ex = { mode: "exclude", folders: ["Private", "Work/Clients"] };
assert.strictEqual(R.isSynced("Notes/a.md", ex), true);
assert.strictEqual(R.isSynced("Private/a.md", ex), false);
assert.strictEqual(R.isSynced("Private", ex), false);
assert.strictEqual(R.isSynced("PrivateStuff/a.md", ex), true, "a rule must not match a sibling with the same prefix");
assert.strictEqual(R.isSynced("Work/Clients/x/y.md", ex), false);
assert.strictEqual(R.isSynced("Work/Other/y.md", ex), true);
assert.strictEqual(R.isSynced("top.md", ex), true);
ok("exclude mode: folders and their subfolders are skipped, prefix-lookalikes are not");

const inc = { mode: "include", folders: ["Projects", "Work/Docs"] };
assert.strictEqual(R.isSynced("Projects/a.md", inc), true);
assert.strictEqual(R.isSynced("Projects/deep/a.md", inc), true);
assert.strictEqual(R.isSynced("Work/Docs/a.md", inc), true);
assert.strictEqual(R.isSynced("Work/a.md", inc), false);
assert.strictEqual(R.isSynced("top.md", inc), false);
assert.strictEqual(R.isSynced("ProjectsOld/a.md", inc), false);
assert.strictEqual(R.isSynced("x.md", { mode: "include", folders: [] }), false);
ok("include mode: only listed folders sync; an empty list syncs nothing");

assert.strictEqual(R.mayContainSynced("Work", inc), true, "must descend through Work to reach Work/Docs");
assert.strictEqual(R.mayContainSynced("Work/Docs/sub", inc), true);
assert.strictEqual(R.mayContainSynced("Other", inc), false);
assert.strictEqual(R.mayContainSynced("Private", ex), false);
assert.strictEqual(R.mayContainSynced("Private/sub", ex), false);
assert.strictEqual(R.mayContainSynced("Work", ex), true, "a parent of an excluded folder still has synced files");
ok("mayContainSynced: descends only where synced files can be");

// ---- toggling ----
assert.deepStrictEqual(R.toggleFolder([], "A/B", true), ["A/B"]);
assert.deepStrictEqual(R.toggleFolder(["A/B"], "A", true), ["A"], "selecting a parent absorbs its children");
assert.deepStrictEqual(R.toggleFolder(["A"], "A/B", true), ["A"], "child of a selected parent adds nothing");
assert.deepStrictEqual(R.toggleFolder(["A", "C"], "A", false), ["C"]);
assert.deepStrictEqual(R.toggleFolder(["A"], "A/B", false), ["A"], "cannot unselect a child of a selected parent");
ok("toggleFolder keeps the rule list minimal");

// ---- real walk ----
(async () => {
	const srv = await startServer();
	const root = path.join(srv.serverRoot, "vault");
	const put = (rel, data = "x") => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, data); };
	put("top.md"); put("Notes/a.md"); put("Notes/img.png"); put("Notes/skip.exe");
	put("Private/secret.md"); put("Private/deep/more.md");
	put("Work/Clients/c.md"); put("Work/Docs/d.md"); put("Work/readme.md");
	put(".hidden/h.md"); put("node_modules/n.md");

	const session = new SftpSession(() => srv.settings);
	await session.connect();
	const wanted = (n) => /\.(md|png)$/.test(n);
	const ignored = (n) => n.startsWith(".") || n === "node_modules";
	const listed = []; // folders actually listed on the server, to prove excluded folders are never visited
	const spy = { readdir: (d) => { listed.push(path.posix.relative("/vault", d) || "."); return session.readdir(d); } };
	const rels = async (rules) => { listed.length = 0; return (await R.collectSyncFiles(spy, "/vault", { rules, isIgnoredName: ignored, isWantedFile: wanted })).map((e) => path.posix.relative("/vault", e.path)).sort(); };

	assert.deepStrictEqual(await rels({ mode: "exclude", folders: [] }),
		["Notes/a.md", "Notes/img.png", "Private/deep/more.md", "Private/secret.md", "Work/Clients/c.md", "Work/Docs/d.md", "Work/readme.md", "top.md"]);
	ok("no rules: every wanted, non-hidden file is collected");

	assert.deepStrictEqual(await rels({ mode: "exclude", folders: ["Private", "Work/Clients"] }),
		["Notes/a.md", "Notes/img.png", "Work/Docs/d.md", "Work/readme.md", "top.md"]);
	assert.ok(!listed.includes("Private") && !listed.includes("Private/deep") && !listed.includes("Work/Clients"), "excluded folders must not even be listed: " + listed);
	ok("exclude: excluded folders are skipped and never listed on the server");

	assert.deepStrictEqual(await rels({ mode: "include", folders: ["Notes", "Work/Docs"] }), ["Notes/a.md", "Notes/img.png", "Work/Docs/d.md"]);
	assert.ok(!listed.includes("Private") && !listed.includes("Work/Clients"), "unselected folders must not be listed: " + listed);
	ok("include: only selected folders are collected, reached through their parents");

	assert.deepStrictEqual(await rels({ mode: "include", folders: [] }), []);
	ok("include with no folders collects nothing");

	session.disconnect(); srv.close();
	console.log(`\n${passed} checks passed`);
	process.exit(0);
})().catch((e) => { console.error("FAILED:", e); process.exit(1); });
