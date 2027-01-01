import { App, Modal, Notice, TFile, apiVersion } from "obsidian";
import { posix } from "path";
import { RemoteOverlayAdapter, registerInIndex } from "./remoteAdapter";
import type { SftpSession } from "./sftp";

type Status = "PASS" | "FAIL" | "INFO";
interface Row {
	status: Status;
	name: string;
	detail: string;
}

export interface ProbeContext {
	app: App;
	overlay: RemoteOverlayAdapter;
	session: SftpSession;
	/** Vault path of the mount folder, for example "Remote". */
	mount: string;
	/** Absolute path of the remote root. */
	remoteRoot: string;
}

const wait = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms));

async function until(cond: () => boolean | Promise<boolean>, ms = 4000): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await cond()) return true;
		await wait(100);
	}
	return cond();
}

function expect(cond: unknown, msg: string): asserts cond {
	if (!cond) throw new Error(msg);
}

/** Names on an object's prototype chain that look like file-index internals. Reported, never called. */
function internalNames(obj: object, re: RegExp): string[] {
	const out = new Set<string>();
	for (let o: object | null = Object.getPrototypeOf(obj) as object | null; o && o !== Object.prototype; o = Object.getPrototypeOf(o) as object | null) {
		for (const n of Object.getOwnPropertyNames(o)) if (re.test(n)) out.add(n);
	}
	return [...out].sort();
}

/**
 * Runs the live-mount experiment against the real app. It only uses public API, creates a couple of
 * clearly named probe files inside the mount folder (and removes them again), and never deletes a
 * file that existed before the probe.
 */
export async function runProbe(ctx: ProbeContext): Promise<Row[]> {
	const { app, overlay, session, mount, remoteRoot } = ctx;
	const vault = app.vault;
	const rows: Row[] = [];
	const info = (name: string, detail: string) => rows.push({ status: "INFO", name, detail });
	const step = async (name: string, fn: () => Promise<string | void>) => {
		try {
			rows.push({ status: "PASS", name, detail: (await fn()) ?? "" });
		} catch (e) {
			rows.push({ status: "FAIL", name, detail: e instanceof Error ? e.message : String(e) });
		}
	};

	const stamp = Date.now();
	const p1 = `${mount}/_probe-${stamp}.md`;
	const p1b = `${mount}/_probe-${stamp}-renamed.md`;
	const p2 = `${mount}/_probe-${stamp}-b.md`;
	const rp = (p: string) => posix.join(remoteRoot, p.slice(mount.length + 1));
	const remoteText = async (p: string) => (await session.readFile(rp(p))).toString("utf8");

	info("Obsidian", `API ${apiVersion}, adapter ${vault.adapter.constructor?.name ?? "?"}`);
	info("Adapter internals (names only)", internalNames(vault.adapter, /reconcile|watch|change|raw|trash|list/i).join(", ") || "none visible");
	info("Vault internals (names only)", internalNames(vault, /reconcile|change|raw|load|register|file/i).join(", ") || "none visible");

	await step("Overlay is installed: mount folder exists and is listed in its parent", async () => {
		expect(await vault.adapter.exists(mount), "adapter.exists(mount) is false");
		const parent = posix.dirname(mount) === "." ? "" : posix.dirname(mount);
		expect((await vault.adapter.list(parent)).folders.includes(mount), "mount folder missing from parent listing");
	});

	let f1: TFile | null = null;
	await step("vault.create writes to the server", async () => {
		f1 = await vault.create(p1, "# Probe\nlinks to [[probe-target]] and tagged #probe-tag\n");
		expect(await until(async () => (await session.stat(rp(p1))) !== null), "file never appeared on the server");
		expect((await remoteText(p1)).startsWith("# Probe"), "server content differs");
	});
	await step("New file is in the index and vault.read returns it", async () => {
		expect(f1 instanceof TFile && vault.getAbstractFileByPath(p1) === f1, "not in the vault index");
		expect((await vault.read(f1)).startsWith("# Probe"), "vault.read content differs");
		expect((await vault.cachedRead(f1)).startsWith("# Probe"), "vault.cachedRead content differs");
	});
	await step("Metadata cache parses links and tags of a remote file", async () => {
		expect(f1, "no file");
		const file = f1;
		const ok = await until(() => {
			const c = app.metadataCache.getFileCache(file);
			return !!c?.links?.length && !!c?.tags?.length;
		}, 6000);
		expect(ok, "no link/tag metadata appeared within 6 s");
	});
	await step("vault.modify updates the server", async () => {
		expect(f1, "no file");
		await vault.modify(f1, "# Probe 2\n");
		expect(await until(async () => (await remoteText(p1)) === "# Probe 2\n"), "server content not updated");
	});
	await step("fileManager.renameFile moves it on the server", async () => {
		expect(f1, "no file");
		await app.fileManager.renameFile(f1, p1b);
		expect(await until(async () => (await session.stat(rp(p1b))) !== null), "renamed file not on the server");
		expect((await session.stat(rp(p1))) === null, "old path still on the server");
		expect(vault.getAbstractFileByPath(p1b) === f1, "index did not follow the rename");
	});

	await step("Registering an existing server file in the index leaves it untouched", async () => {
		const listed = await vault.adapter.list(mount);
		const existing = listed.files.find((f) => f.endsWith(".md") && !f.includes("_probe-"));
		if (!existing) {
			info("Register existing file", "skipped: no .md file in the top level of the remote folder");
			return "skipped";
		}
		if (vault.getAbstractFileByPath(existing)) return `${existing} was already indexed`;
		const before = await session.stat(rp(existing));
		await registerInIndex(vault, overlay, existing, true);
		const file = vault.getAbstractFileByPath(existing);
		expect(file instanceof TFile, "not indexed after registerInIndex");
		const after = await session.stat(rp(existing));
		expect(before && after && before.mtime === after.mtime && before.size === after.size, "server copy changed while registering");
		expect((await vault.read(file)) === (await remoteText(existing)), "vault.read differs from server");
		return `${existing} indexed, server copy unchanged`;
	});

	await step("Server-side edit: set up", async () => {
		await vault.create(p2, "before");
	});
	{
		let modified = false;
		const ref = vault.on("modify", (f) => {
			if (f.path === p2) modified = true;
		});
		await session.writeFile(rp(p2), Buffer.from("changed on the server"));
		await wait(3500);
		vault.offref(ref);
		const f = vault.getAbstractFileByPath(p2);
		const fresh = f instanceof TFile ? (await vault.read(f)) === "changed on the server" : false;
		if (modified) rows.push({ status: "PASS", name: "Vault notices server-side edits live", detail: "a modify event fired" });
		else
			info(
				"Vault notices server-side edits live",
				`NO. No modify event within 3.5 s, so open notes, search and links do not refresh by themselves. vault.read ${fresh ? "does" : "does not"} return the new text when asked. A polling watcher is needed.`,
			);
	}

	await step("fileManager.trashFile removes files from server and index", async () => {
		for (const p of [p1b, p2]) {
			const f = vault.getAbstractFileByPath(p);
			if (f) await app.fileManager.trashFile(f);
		}
		expect(await until(async () => (await session.stat(rp(p1b))) === null && (await session.stat(rp(p2))) === null), "probe files still at original server path");
		expect(!vault.getAbstractFileByPath(p1b) && !vault.getAbstractFileByPath(p2), "still in the vault index");
	});

	const url = vault.adapter.getResourcePath(`${mount}/x.png`);
	info("getResourcePath for a remote path", url);
	const m = overlay.metrics;
	info("Server round trips so far", `list ${m.list}, stat ${m.stat} (+${m.statFromCache} cached), read ${m.read}, write ${m.write}`);
	return rows;
}

export class ProbeModal extends Modal {
	constructor(app: App, private rows: Row[]) {
		super(app);
	}

	toMarkdown(): string {
		const lines = ["| Result | Check | Detail |", "|---|---|---|"];
		for (const r of this.rows) lines.push(`| ${r.status} | ${r.name} | ${r.detail.replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
		return lines.join("\n");
	}

	onOpen(): void {
		this.titleEl.setText("Live mount probe");
		const pass = this.rows.filter((r) => r.status === "PASS").length;
		const fail = this.rows.filter((r) => r.status === "FAIL").length;
		this.contentEl.createEl("p", { text: `${pass} passed, ${fail} failed. Copy the report to share it.` });
		const pre = this.contentEl.createEl("pre", { cls: "ssh-remote-pre" });
		pre.setText(this.rows.map((r) => `${r.status.padEnd(4)}  ${r.name}${r.detail ? "\n        " + r.detail : ""}`).join("\n"));
		const row = this.contentEl.createDiv({ cls: "modal-button-container" });
		row.createEl("button", { text: "Copy report", cls: "mod-cta" }).onclick = () => {
			void navigator.clipboard.writeText(this.toMarkdown()).then(() => new Notice("Report copied"));
		};
		row.createEl("button", { text: "Close" }).onclick = () => this.close();
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
