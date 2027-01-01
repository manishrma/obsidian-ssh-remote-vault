// Copies the built plugin into an Obsidian vault.
//   npm run install-plugin -- "/path/to/your/vault"
// Builds first if main.js is missing. Safe to run again to update an installed copy.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const fail = (msg) => {
	console.error(`\nError: ${msg}\n`);
	process.exit(1);
};

const arg = process.argv[2] ?? process.env.OBSIDIAN_VAULT;
if (!arg || arg.startsWith("-")) {
	fail('Pass the path of your vault, for example:\n  npm run install-plugin -- "~/Documents/My Vault"\n(or set the OBSIDIAN_VAULT environment variable)');
}

const vault = resolve(arg === "~" ? homedir() : arg.startsWith("~/") ? join(homedir(), arg.slice(2)) : arg);
if (!existsSync(vault) || !statSync(vault).isDirectory()) fail(`${vault} is not a folder.`);
if (!existsSync(join(vault, ".obsidian"))) {
	fail(`${vault} has no .obsidian folder, so it does not look like a vault that Obsidian has opened.\nOpen the folder in Obsidian once (Open folder as vault), then run this again.`);
}

if (!existsSync("main.js")) {
	console.log("main.js not found, building first...");
	const r = spawnSync("npm", ["run", "build"], { stdio: "inherit", shell: process.platform === "win32" });
	if (r.status !== 0) fail("The build failed. Fix the errors above and try again.");
}

const { id, version } = JSON.parse(readFileSync("manifest.json", "utf8"));
const target = join(vault, ".obsidian", "plugins", id);
mkdirSync(target, { recursive: true });
for (const f of ["main.js", "manifest.json", "styles.css"]) copyFileSync(f, join(target, f));

console.log(`Installed ${id} ${version} into:\n  ${target}\n`);
console.log("Next: in Obsidian open Settings > Community plugins, turn off Restricted mode,");
console.log("press the reload icon next to 'Installed plugins', and enable the plugin.");
