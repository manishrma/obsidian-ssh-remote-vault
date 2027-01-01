// How the plugin finds host, user and keys: through the installed `ssh -G` when there is one, and
// how it logs in when several keys exist, one is the wrong key, or one needs a passphrase.
const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");
const { utils } = require("ssh2");
const { startServer } = require("./server.cjs");
const { SftpSession, resolveTarget, parseSshG, sshEffectiveConfig, friendlyError, planAuth, resolveAddress } = require(process.argv[2]);

let passed = 0;
const ok = (n) => { passed++; console.log("  ok  " + n); };
const skip = (n) => console.log("  SKIP " + n);

(async () => {
	const srv = await startServer();
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sshg-"));
	const home = path.join(tmp, "home");
	fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	delete process.env.SSH_AUTH_SOCK;

	const wrongKey = path.join(tmp, "wrong_key");
	for (;;) { const k = utils.generateKeyPairSync("ed25519"); if (!(utils.parseKey(k.private) instanceof Error)) { fs.writeFileSync(wrongKey, k.private, { mode: 0o600 }); break; } }
	const lockedKey = path.join(tmp, "locked_key");
	for (;;) { const k = utils.generateKeyPairSync("ed25519", { passphrase: "pw", cipher: "aes256-cbc" }); if (!(utils.parseKey(k.private, "pw") instanceof Error)) { fs.writeFileSync(lockedKey, k.private, { mode: 0o600 }); break; } }
	const base = { host: "", port: 0, username: "", privateKeyPath: "", passphrase: "", useAgent: false, hostFingerprint: srv.fingerprint };

	// ---- parser for `ssh -G` output ----
	const g = parseSshG("hostname 10.0.0.5\nuser bob\nport 2222\nidentityfile ~/.ssh/a\nidentityfile ~/.ssh/b\nproxyjump none\n");
	assert.deepStrictEqual(g.get("identityfile"), ["~/.ssh/a", "~/.ssh/b"]);
	assert.strictEqual(g.get("hostname")[0], "10.0.0.5");
	ok("parseSshG keeps every identityfile line in order");

	// ---- several keys, the first one wrong: the right one is still used (plugin's own parser) ----
	process.env.SSH_REMOTE_VAULT_NO_SSH_G = "1";
	fs.writeFileSync(path.join(home, ".ssh", "config"), `Host box\n  HostName 127.0.0.1\n  Port ${srv.port}\n  User tester\n  IdentityFile ${wrongKey}\n  IdentityFile ${lockedKey}\n  IdentityFile ${srv.keyFile}\n`);
	let t = resolveTarget({ ...base, host: "box" });
	assert.deepStrictEqual(t.keyPaths, [wrongKey, lockedKey, srv.keyFile]);
	assert.strictEqual(t.source, "config");
	let s = new SftpSession(() => ({ ...base, host: "box" }));
	await s.connect();
	assert.ok(s.connected);
	s.disconnect();
	ok("tries every IdentityFile in order, skipping a wrong key and a locked key, and logs in");

	// ---- an IP address as host still picks up User/IdentityFile from Host * ----
	fs.writeFileSync(path.join(home, ".ssh", "config"), `Host *\n  User tester\n  IdentityFile ${srv.keyFile}\n`);
	t = resolveTarget({ ...base, host: "127.0.0.1", port: srv.port });
	assert.strictEqual(t.username, "tester");
	assert.deepStrictEqual(t.keyPaths, [srv.keyFile]);
	s = new SftpSession(() => ({ ...base, host: "127.0.0.1", port: srv.port }));
	await s.connect();
	s.disconnect();
	ok("an IP address as host uses User and IdentityFile from a Host * block");

	// ---- a refused login says who it logged in as and what it tried ----
	fs.writeFileSync(path.join(home, ".ssh", "config"), `Host box\n  HostName 127.0.0.1\n  Port ${srv.port}\n  User nobody\n  IdentityFile ${srv.keyFile}\n  IdentityFile ${lockedKey}\n`);
	s = new SftpSession(() => ({ ...base, host: "box" }));
	const err = await s.connect().then(() => null, (e) => e);
	assert.ok(err, "login as the wrong user must fail");
	const msg = friendlyError(err);
	assert.match(msg, /"nobody"/);
	assert.match(msg, /tried .*~?.*id_test/);
	assert.match(msg, /passphrase-protected .*locked_key/);
	assert.doesNotMatch(msg, /authorized_keys/);
	ok("a refused login names the user, the keys tried, and the passphrase-protected key it skipped");

	// ---- a passphrase in settings unlocks the locked key ----
	fs.writeFileSync(path.join(home, ".ssh", "config"), `Host box\n  HostName 127.0.0.1\n  Port ${srv.port}\n  User tester\n  IdentityFile ${lockedKey}\n`);
	t = resolveTarget({ ...base, host: "box" });
	const without = planAuth({ ...base, host: "box" }, t);
	assert.deepStrictEqual(without.locked, [lockedKey]);
	assert.strictEqual(without.methods.length, 0);
	const withPw = planAuth({ ...base, host: "box", passphrase: "pw" }, t);
	assert.deepStrictEqual(withPw.locked, []);
	assert.strictEqual(withPw.methods.length, 1);
	await assert.rejects(new SftpSession(() => ({ ...base, host: "box" })).connect(), /needs a passphrase/);
	ok("an encrypted key is skipped with a clear message, and used once the passphrase is set");

	// ---- .local names: the hint mentions the IP fallback ----
	assert.match(friendlyError(new Error("getaddrinfo ENOTFOUND mymac.local")), /Host not found: "mymac\.local"/);
	ok("host-not-found message for a .local name");

	// ---- address lookup ----
	assert.strictEqual(await resolveAddress("127.0.0.1"), "127.0.0.1");
	assert.strictEqual(await resolveAddress("localhost"), "localhost", "a name that resolves is kept, so every address can be tried");
	await assert.rejects(resolveAddress("no-such-host-for-test.invalid"), /ENOTFOUND|EAI_AGAIN/);
	ok("resolveAddress passes IPs and resolvable names through, and reports unknown names as ENOTFOUND");

	// ---- the real ssh client, when installed ----
	delete process.env.SSH_REMOTE_VAULT_NO_SSH_G;
	const cfgFile = path.join(tmp, "ssh_config");
	fs.writeFileSync(cfgFile, `Host alias-a\n  Hostname 127.0.0.1\n  port ${srv.port}\n  user tester\n  IdentityFile ${wrongKey}\n  IdentityFile ${srv.keyFile}\n\nMatch host 127.0.0.2\n  User matched\n`);
	process.env.SSH_REMOTE_VAULT_SSH_CONFIG = cfgFile;
	if (!sshEffectiveConfig("alias-a")) {
		skip("ssh -G: no OpenSSH client on this machine");
	} else {
		t = resolveTarget({ ...base, host: "alias-a" });
		assert.strictEqual(t.source, "ssh");
		assert.strictEqual(t.host, "127.0.0.1");
		assert.strictEqual(t.port, srv.port);
		assert.strictEqual(t.username, "tester");
		assert.deepStrictEqual(t.keyPaths, [wrongKey, srv.keyFile]);
		assert.strictEqual(resolveTarget({ ...base, host: "127.0.0.2" }).username, "matched", "Match blocks are applied by ssh");
		s = new SftpSession(() => ({ ...base, host: "alias-a" }));
		await s.connect();
		s.disconnect();
		ok("ssh -G: uses the installed ssh's view of the config (Match blocks too) and logs in");
	}

	srv.close();
	fs.rmSync(tmp, { recursive: true, force: true });
	console.log(`\n${passed} checks passed`);
	process.exit(0);
})().catch((e) => { console.error("\nFAILED:", e); process.exit(1); });
