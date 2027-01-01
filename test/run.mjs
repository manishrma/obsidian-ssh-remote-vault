// Bundles the plugin modules for Node and runs every test file against them.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "ssh-remote-bundle-"));
const common = { bundle: true, platform: "node", format: "cjs", logLevel: "warning", external: ["cpu-features", "obsidian"], loader: { ".node": "empty" } };
const out = (n) => join(dir, n + ".cjs");
await build({ ...common, entryPoints: ["src/sftp.ts"], outfile: out("sftp") });
await build({ ...common, entryPoints: ["src/remoteAdapter.ts"], outfile: out("overlay") });
await build({ ...common, entryPoints: ["src/probe.ts"], outfile: out("probe") });
await build({ ...common, entryPoints: ["src/syncRules.ts"], outfile: out("rules") });
await build({ ...common, entryPoints: ["src/main.ts"], outfile: out("main") });

const run = (title, file, args) => {
	console.log(`\n== ${title}`);
	// The suites use a fake home folder, so they read SSH config with the plugin's own parser, not the
	// machine's ssh. test/sshg.test.cjs covers the `ssh -G` path separately.
	const r = spawnSync(process.execPath, [file, ...args], { stdio: "inherit", env: { ...process.env, NODE_PATH: resolve("node_modules"), SSH_REMOTE_VAULT_NO_SSH_G: file.endsWith("sshg.test.cjs") ? "" : "1" } });
	if (r.status !== 0) process.exit(r.status ?? 1);
};
run("SSH and SFTP layer", "test/sftp.test.cjs", [out("sftp")]);
run("SSH config via the installed ssh client, and login fallbacks", "test/sshg.test.cjs", [out("sftp")]);
run("Folder include/exclude rules", "test/rules.test.cjs", [out("rules"), out("sftp")]);
run("Two-way sync, end to end (real plugin code)", "test/sync.e2e.test.cjs", [out("main")]);
run("Two-way sync, whole-vault mirror mode", "test/sync.e2e.test.cjs", [out("main"), "vault"]);
run("Remote overlay adapter", "test/adapter.test.cjs", [out("overlay"), out("sftp")]);
run("Live mount probe logic", "test/probe.test.cjs", [out("probe"), out("overlay"), out("sftp")]);
