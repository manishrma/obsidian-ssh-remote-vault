// Integration test: SftpSession (the plugin's SSH layer) against an in-process SSH+SFTP server.
const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");
const { Server, utils } = require("ssh2");
const { STATUS_CODE } = utils.sftp;

const bundle = process.argv[2];
const { SftpSession, fetchHostFingerprint, fingerprintOf, resolveTarget, friendlyError } = require(bundle);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sshtest-"));
const serverRoot = path.join(tmp, "server-root");
fs.mkdirSync(path.join(serverRoot, "notes", "sub"), { recursive: true });
fs.writeFileSync(path.join(serverRoot, "notes", "hello.md"), "# hello\n");
fs.writeFileSync(path.join(serverRoot, "notes", "sub", "deep.md"), "deep");

const clientKey = utils.generateKeyPairSync("ed25519");
const hostKey = utils.generateKeyPairSync("ed25519");
const otherHostKey = utils.generateKeyPairSync("ed25519");
const allowedPub = utils.parseKey(clientKey.public);

// fake HOME with ~/.ssh/config + key so alias resolution is exercised
const fakeHome = path.join(tmp, "home");
fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
fs.writeFileSync(path.join(fakeHome, ".ssh", "id_test"), clientKey.private, { mode: 0o600 });

const real = (p) => path.join(serverRoot, path.posix.normalize("/" + p));
const attrsOf = (st) => ({ mode: st.mode, uid: st.uid, gid: st.gid, size: st.size, atime: Math.floor(st.atimeMs / 1000), mtime: Math.floor(st.mtimeMs / 1000) });
const errCode = (e) => (e && e.code === "ENOENT" ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE);

function makeServer(hk) {
	return new Server({ hostKeys: [hk.private] }, (client) => {
		client.on("authentication", (ctx) => {
			if (ctx.method === "publickey" && ctx.username === "tester" && ctx.key.algo === allowedPub.type && Buffer.compare(ctx.key.data, allowedPub.getPublicSSH()) === 0) {
				if (ctx.signature && allowedPub.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject();
				return ctx.accept();
			}
			ctx.reject(["publickey"]);
		});
		client.on("ready", () => {
			client.on("session", (accept) => {
				const session = accept();
				session.on("sftp", (accept2) => {
					const sftp = accept2();
					const handles = new Map();
					let next = 1;
					const newHandle = (v) => { const id = next++; handles.set(id, v); const b = Buffer.alloc(4); b.writeUInt32BE(id); return b; };
					const get = (h) => handles.get(h.readUInt32BE(0));
					sftp.on("REALPATH", (id, p) => {
						const v = path.posix.normalize(p === "." ? "/home/tester" : p.startsWith("/") ? p : "/home/tester/" + p);
						sftp.name(id, [{ filename: v, longname: v, attrs: {} }]);
					});
					sftp.on("STAT", (id, p) => fs.stat(real(p), (e, st) => (e ? sftp.status(id, errCode(e)) : sftp.attrs(id, attrsOf(st)))));
					sftp.on("LSTAT", (id, p) => fs.lstat(real(p), (e, st) => (e ? sftp.status(id, errCode(e)) : sftp.attrs(id, attrsOf(st)))));
					sftp.on("FSTAT", (id, h) => fs.fstat(get(h).fd, (e, st) => (e ? sftp.status(id, STATUS_CODE.FAILURE) : sftp.attrs(id, attrsOf(st)))));
					sftp.on("OPEN", (id, p, flags) => fs.open(real(p), utils.sftp.flagsToString(flags), 0o644, (e, fd) => (e ? sftp.status(id, errCode(e)) : sftp.handle(id, newHandle({ fd })))));
					sftp.on("READ", (id, h, off, len) => {
						const buf = Buffer.alloc(len);
						fs.read(get(h).fd, buf, 0, len, off, (e, n) => (e ? sftp.status(id, STATUS_CODE.FAILURE) : n === 0 ? sftp.status(id, STATUS_CODE.EOF) : sftp.data(id, buf.subarray(0, n))));
					});
					sftp.on("WRITE", (id, h, off, data) => fs.write(get(h).fd, data, 0, data.length, off, (e) => sftp.status(id, e ? STATUS_CODE.FAILURE : STATUS_CODE.OK)));
					sftp.on("CLOSE", (id, h) => {
						const v = get(h);
						handles.delete(h.readUInt32BE(0));
						if (v && v.fd !== undefined) fs.close(v.fd, () => sftp.status(id, STATUS_CODE.OK));
						else sftp.status(id, STATUS_CODE.OK);
					});
					sftp.on("OPENDIR", (id, p) => fs.readdir(real(p), (e, names) => (e ? sftp.status(id, errCode(e)) : sftp.handle(id, newHandle({ dir: real(p), names, done: false })))));
					sftp.on("READDIR", (id, h) => {
						const v = get(h);
						if (v.done) return sftp.status(id, STATUS_CODE.EOF);
						v.done = true;
						const list = v.names.map((n) => {
							const st = fs.lstatSync(path.join(v.dir, n));
							return { filename: n, longname: n, attrs: attrsOf(st) };
						});
						list.length ? sftp.name(id, list) : sftp.status(id, STATUS_CODE.EOF);
					});
					sftp.on("MKDIR", (id, p) => fs.mkdir(real(p), (e) => sftp.status(id, e ? STATUS_CODE.FAILURE : STATUS_CODE.OK)));
					sftp.on("RMDIR", (id, p) => fs.rmdir(real(p), (e) => sftp.status(id, e ? STATUS_CODE.FAILURE : STATUS_CODE.OK)));
					sftp.on("REMOVE", (id, p) => fs.unlink(real(p), (e) => sftp.status(id, e ? errCode(e) : STATUS_CODE.OK)));
					sftp.on("RENAME", (id, a, b) => fs.rename(real(a), real(b), (e) => sftp.status(id, e ? STATUS_CODE.FAILURE : STATUS_CODE.OK)));
				});
			});
		});
		client.on("error", () => {});
	});
}

const listen = (srv) => new Promise((res) => srv.listen(0, "127.0.0.1", () => res(srv.address().port)));
let passed = 0;
const ok = (name) => { passed++; console.log("  ok  " + name); };

(async () => {
	const srv = makeServer(hostKey);
	const port = await listen(srv);
	const srv2 = makeServer(otherHostKey);
	const port2 = await listen(srv2);

	const base = { host: "127.0.0.1", port, username: "tester", privateKeyPath: path.join(fakeHome, ".ssh", "id_test"), passphrase: "", useAgent: false, hostFingerprint: "" };

	// 1. host key discovery matches the real key's fingerprint
	const fp = await fetchHostFingerprint(base);
	assert.strictEqual(fp, fingerprintOf(utils.parseKey(hostKey.public).getPublicSSH()));
	assert.match(fp, /^SHA256:[A-Za-z0-9+/]{43}$/);
	ok("fetchHostFingerprint returns OpenSSH-style SHA256 fingerprint");

	// 2. refuses to connect until a host key is pinned
	let s = new SftpSession(() => base);
	await assert.rejects(s.connect(), /not trusted yet/);
	ok("refuses connection with no pinned host key");

	// 3. key auth + sftp with pinned key
	const cfg = { ...base, hostFingerprint: fp };
	s = new SftpSession(() => cfg);
	await s.connect();
	assert.ok(s.connected);
	ok("public-key authentication + SFTP subsystem");

	// 4. home / ~ expansion
	assert.strictEqual(await s.homeDir(), "/home/tester");
	assert.strictEqual(await s.resolveRemotePath("~/notes"), "/home/tester/notes");
	assert.strictEqual(await s.resolveRemotePath("/srv//x/../notes"), "/srv/notes");
	ok("home dir + '~' expansion");

	// server maps every virtual path under serverRoot, so use /notes directly
	const list = await s.readdir("/notes");
	const names = list.map((e) => `${e.name}${e.isDir ? "/" : ""}`).sort();
	assert.deepStrictEqual(names, ["hello.md", "sub/"]);
	assert.ok(list.find((e) => e.name === "hello.md").size === 8);
	ok("readdir reports files, folders, sizes");

	assert.strictEqual((await s.readFile("/notes/hello.md")).toString(), "# hello\n");
	ok("readFile");

	assert.strictEqual(await s.stat("/notes/nope.md"), null);
	assert.strictEqual((await s.stat("/notes/sub")).isDir, true);
	ok("stat (missing -> null, dir -> isDir)");

	await s.mkdirp("/notes/a/b/c");
	await s.writeFile("/notes/a/b/c/new.md", Buffer.from("new note ✓ unicode"));
	assert.strictEqual(fs.readFileSync(path.join(serverRoot, "notes/a/b/c/new.md"), "utf8"), "new note ✓ unicode");
	ok("mkdirp + writeFile (utf-8 content lands on disk)");

	const big = Buffer.alloc(5 * 1024 * 1024, 7);
	await s.writeFile("/notes/big.bin", big);
	assert.ok((await s.readFile("/notes/big.bin")).equals(big));
	ok("5 MiB binary round-trip");

	// overwrite shorter content must truncate
	await s.writeFile("/notes/hello.md", Buffer.from("x"));
	assert.strictEqual((await s.readFile("/notes/hello.md")).toString(), "x");
	ok("overwrite truncates");

	await s.rename("/notes/a/b/c/new.md", "/notes/a/renamed.md");
	assert.strictEqual(await s.stat("/notes/a/b/c/new.md"), null);
	assert.ok(await s.stat("/notes/a/renamed.md"));
	await s.unlink("/notes/a/renamed.md");
	assert.strictEqual(await s.stat("/notes/a/renamed.md"), null);
	ok("rename + unlink");

	// 5. reconnect after the connection drops
	s.client.end();
	await new Promise((r) => setTimeout(r, 200));
	assert.strictEqual(s.connected, false);
	assert.strictEqual((await s.readFile("/notes/sub/deep.md")).toString(), "deep");
	ok("auto-reconnect after connection drop");

	// 6. wrong host key rejected
	const bad = new SftpSession(() => ({ ...cfg, port: port2 }));
	await assert.rejects(bad.connect(), /Host denied|verification failed/i);
	ok("host key mismatch is rejected");

	// 7. ~/.ssh/config alias supplies host/port/user/key
	process.env.HOME = fakeHome;
	fs.writeFileSync(path.join(fakeHome, ".ssh", "config"), `Host notebox\n  HostName 127.0.0.1\n  Port ${port}\n  User tester\n  IdentityFile ~/.ssh/id_test\n`);
	const t = resolveTarget({ ...base, host: "notebox", port: 0, username: "", privateKeyPath: "" });
	assert.deepStrictEqual({ host: t.host, port: t.port, username: t.username, keyPath: t.keyPath }, { host: "127.0.0.1", port, username: "tester", keyPath: path.join(fakeHome, ".ssh", "id_test") });
	const viaAlias = new SftpSession(() => ({ host: "notebox", port: 0, username: "", privateKeyPath: "", passphrase: "", useAgent: false, hostFingerprint: fp }));
	await viaAlias.connect();
	assert.strictEqual((await viaAlias.readFile("/notes/sub/deep.md")).toString(), "deep");
	ok("~/.ssh/config alias (HostName/Port/User/IdentityFile) end-to-end");

	// 7b. alias kept in an included file, written with lower-case keywords
	fs.writeFileSync(path.join(fakeHome, ".ssh", "config"), `Include config.alias\nInclude conf.d/*.conf\n\nHost *\n  ServerAliveInterval 30\n`);
	fs.writeFileSync(path.join(fakeHome, ".ssh", "config.alias"), `Host notebox other\n  Hostname 127.0.0.1\n  port ${port}\n  user tester\n  identityfile ~/.ssh/id_test\n`);
	fs.mkdirSync(path.join(fakeHome, ".ssh", "conf.d"), { recursive: true });
	fs.writeFileSync(path.join(fakeHome, ".ssh", "conf.d", "work.conf"), `Host workbox\n  HostName 127.0.0.2\n  User worker\n`);
	const ti = resolveTarget({ ...base, host: "notebox", port: 0, username: "", privateKeyPath: "" });
	assert.deepStrictEqual({ host: ti.host, port: ti.port, username: ti.username, keyPath: ti.keyPath }, { host: "127.0.0.1", port, username: "tester", keyPath: path.join(fakeHome, ".ssh", "id_test") });
	const w = resolveTarget({ ...base, host: "workbox", port: 0, username: "", privateKeyPath: "" });
	assert.strictEqual(w.host, "127.0.0.2");
	assert.strictEqual(w.username, "worker");
	const viaInclude = new SftpSession(() => ({ host: "notebox", port: 0, username: "", privateKeyPath: "", passphrase: "", useAgent: false, hostFingerprint: fp }));
	await viaInclude.connect();
	assert.strictEqual((await viaInclude.readFile("/notes/sub/deep.md")).toString(), "deep");
	viaInclude.disconnect();
	ok("alias from an Included file (config.alias, conf.d/*.conf), lower-case keywords, end-to-end");
	assert.match(friendlyError(new Error("getaddrinfo ENOTFOUND nosuchalias")), /Host not found: "nosuchalias"/);
	ok("host-not-found message names the host it tried");

	// 8. wrong user fails auth with a clear error
	const wrongUser = new SftpSession(() => ({ ...cfg, username: "intruder" }));
	await assert.rejects(wrongUser.connect(), /authentication methods failed/i);
	ok("unauthorised user is rejected");

	[s, viaAlias].forEach((x) => x.disconnect());
	srv.close(); srv2.close();
	fs.rmSync(tmp, { recursive: true, force: true });
	console.log(`\n${passed} checks passed`);
	process.exit(0);
})().catch((e) => { console.error("\nFAILED:", e); process.exit(1); });
