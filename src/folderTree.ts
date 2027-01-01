import { SyncMode, isWithin, toggleFolder } from "./syncRules";

export interface FolderTreeOptions {
	/** Names of the sub-folders of `dirRel` ("" is the remote root). */
	listFolders: (dirRel: string) => Promise<string[]>;
	mode: SyncMode;
	/** Currently selected folders, relative to the remote root. */
	selected: string[];
	onChange: (folders: string[]) => void;
}

export interface FolderTree {
	selected(): string[];
}

const join = (a: string, b: string) => (a ? `${a}/${b}` : b);

/**
 * Lazy, checkable tree of remote folders. A checked folder is a rule that covers everything below it;
 * its sub-folders are shown checked and locked, so the list never holds redundant entries.
 * Free of Obsidian imports apart from the DOM helpers Obsidian adds to every element.
 */
export function createFolderTree(parent: HTMLElement, opts: FolderTreeOptions): FolderTree {
	let folders = [...opts.selected].sort();
	const boxes = new Map<string, HTMLInputElement>();

	const meaning = opts.mode === "include" ? "Checked folders are synced; everything else is left alone." : "Checked folders are NOT synced; everything else is.";
	parent.createDiv({ cls: "ssh-tree-hint", text: meaning });
	const box = parent.createDiv({ cls: "ssh-tree" });

	const refresh = () => {
		for (const [rel, cb] of boxes) {
			cb.checked = folders.some((f) => isWithin(rel, f));
			cb.disabled = folders.some((f) => f !== rel && isWithin(rel, f));
			cb.closest(".ssh-tree-row")?.toggleClass("is-locked", cb.disabled);
		}
	};

	const load = async (into: HTMLElement, dirRel: string, depth: number): Promise<void> => {
		let names: string[];
		try {
			names = [...(await opts.listFolders(dirRel))].sort((a, b) => a.localeCompare(b));
		} catch (e) {
			into.createDiv({ cls: "ssh-tree-empty", text: `Could not list this folder: ${e instanceof Error ? e.message : String(e)}` });
			return;
		}
		if (!names.length) into.createDiv({ cls: "ssh-tree-empty", text: "No sub-folders" }).style.paddingLeft = `${depth * 18 + 30}px`;

		for (const name of names) {
			const rel = join(dirRel, name);
			const node = into.createDiv({ cls: "ssh-tree-node" });
			const row = node.createDiv({ cls: "ssh-tree-row" });
			row.style.paddingLeft = `${depth * 18 + 6}px`;
			const twisty = row.createSpan({ cls: "ssh-tree-twisty", text: "\u25B8" });
			const cb = row.createEl("input", { type: "checkbox" });
			row.createSpan({ cls: "ssh-tree-name", text: name });
			boxes.set(rel, cb);

			cb.addEventListener("change", () => {
				folders = toggleFolder(folders, rel, cb.checked);
				refresh();
				opts.onChange([...folders]);
			});

			const children = node.createDiv({ cls: "ssh-tree-children is-collapsed" });
			let loaded = false;
			let open = false;
			const toggle = () => {
				open = !open;
				twisty.setText(open ? "\u25BE" : "\u25B8");
				children.toggleClass("is-collapsed", !open);
				if (open && !loaded) {
					loaded = true;
					children.createDiv({ cls: "ssh-tree-empty", text: "Loading..." }).style.paddingLeft = `${(depth + 1) * 18 + 30}px`;
					void load(children, rel, depth + 1).then(() => {
						children.firstElementChild?.remove(); // the "Loading..." line
						refresh();
					});
				}
			};
			twisty.addEventListener("click", toggle);
			row.querySelector(".ssh-tree-name")?.addEventListener("click", toggle);
		}
		refresh();
	};

	void load(box, "", 0);
	return { selected: () => [...folders] };
}
