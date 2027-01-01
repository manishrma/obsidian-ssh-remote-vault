// Shared in-process SSH + SFTP server for tests. Virtual path /x maps to <serverRoot>/x.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Server, utils } = require("ssh2");
const { STATUS_CODE } = utils.sftp;

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sshtest-"));
const serverRoot = path.join(tmp, "server-root");
fs.mkdirSync(serverRoot, { recursive: true });

// ssh2's generator occasionally (about 1 in 400) emits an ed25519 key that its own parser rejects, so retry until it parses.
function newKey() {
	for (;;) {
		const k = utils.generateKeyPairSync("ed25519");
		if (!(utils.parseKey(k.private) instanceof Error)) return k;
	}
}
const clientKey = newKey();
const hostKey = newKey();
const otherHostKey = newKey();
const allowedPub = utils.parseKey(clientKey.public);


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


async function startServer() {
	const srv = makeServer(hostKey);
	const port = await new Promise((res) => srv.listen(0, "127.0.0.1", () => res(srv.address().port)));
	const keyFile = path.join(tmp, "id_test");
	fs.writeFileSync(keyFile, clientKey.private, { mode: 0o600 });
	const fingerprint = "SHA256:" + require("crypto").createHash("sha256").update(utils.parseKey(hostKey.public).getPublicSSH()).digest("base64").replace(/=+$/, "");
	return {
		port, serverRoot, keyFile, fingerprint,
		settings: { host: "127.0.0.1", port, username: "tester", privateKeyPath: keyFile, passphrase: "", useAgent: false, hostFingerprint: fingerprint },
		close() { srv.close(); fs.rmSync(tmp, { recursive: true, force: true }); },
	};
}
module.exports = { startServer };
