import { posix } from "path";
import type { RemoteEntry } from "./sftp";

/**
 * Which folders take part in sync. Rules are folder paths relative to the remote root, for example
 * "Projects" or "Work/Clients". A rule covers that folder and everything below it.
 *
 * - "exclude": everything syncs except the listed folders.
 * - "include": only the listed folders sync. An empty list syncs nothing.
 */
export type SyncMode = "exclude" | "include";

export interface SyncRules {
	mode: SyncMode;
	folders: string[];
}

/** One folder per line (or comma separated). Normalises slashes, drops blanks, "./" prefixes and duplicates. */
export function parseFolderList(text: string): string[] {
	const seen = new Set<string>();
	for (const raw of text.split(/[\n,]/)) {
		const cleaned = raw.trim().replace(/\\/g, "/").replace(/^\.?\/+/, "").replace(/\/+$/, "");
		if (!cleaned || cleaned === ".") continue;
		const norm = posix.normalize(cleaned);
		if (norm.startsWith("..")) continue; // never allow leaving the remote root
		seen.add(norm);
	}
	return [...seen].sort();
}

export function formatFolderList(folders: string[]): string {
	return folders.join("\n");
}

/** True when `rel` is `rule` or lies inside it. */
export function isWithin(rel: string, rule: string): boolean {
	return rel === rule || rel.startsWith(rule + "/");
}

/** Whether a file or folder at `rel` (relative to the remote root, no leading slash) takes part in sync. */
export function isSynced(rel: string, rules: SyncRules): boolean {
	const hit = rules.folders.some((f) => isWithin(rel, f));
	return rules.mode === "exclude" ? !hit : hit;
}

/** Whether it is worth listing folder `dirRel`: it may hold synced files, now or deeper down. */
export function mayContainSynced(dirRel: string, rules: SyncRules): boolean {
	if (rules.mode === "exclude") return !rules.folders.some((f) => isWithin(dirRel, f));
	// include mode: inside a selected folder, or on the way to one
	return rules.folders.some((f) => isWithin(dirRel, f) || isWithin(f, dirRel));
}

export interface WalkOptions {
	rules: SyncRules;
	isIgnoredName: (name: string) => boolean;
	isWantedFile: (name: string) => boolean;
}

/** Collects every remote file that should sync, listing only folders the rules allow. */
export async function collectSyncFiles(
	session: { readdir(dir: string): Promise<RemoteEntry[]> },
	root: string,
	opts: WalkOptions,
): Promise<RemoteEntry[]> {
	const out: RemoteEntry[] = [];
	const visit = async (dir: string): Promise<void> => {
		for (const e of await session.readdir(dir)) {
			if (opts.isIgnoredName(e.name)) continue;
			const rel = posix.relative(root, e.path);
			if (e.isDir) {
				if (mayContainSynced(rel, opts.rules)) await visit(e.path);
			} else if (opts.isWantedFile(e.name) && isSynced(rel, opts.rules)) {
				out.push(e);
			}
		}
	};
	await visit(root);
	return out;
}

/** Add or remove one folder from a rule list, keeping the list free of redundant children. */
export function toggleFolder(folders: string[], rel: string, on: boolean): string[] {
	const without = folders.filter((f) => f !== rel);
	if (!on) return without.sort();
	if (without.some((f) => isWithin(rel, f))) return without.sort(); // already covered by a parent
	return [...without.filter((f) => !isWithin(f, rel)), rel].sort(); // a new parent absorbs its children
}
