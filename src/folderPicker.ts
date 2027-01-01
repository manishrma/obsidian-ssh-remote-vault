import { App, Modal } from "obsidian";
import { posix } from "path";
import { createFolderTree, FolderTree } from "./folderTree";
import type { SftpSession } from "./sftp";
import type { SyncMode } from "./syncRules";

/** Dialog that browses the server and lets the user tick the folders to sync (or to skip). */
export class FolderPickerModal extends Modal {
	private tree: FolderTree | null = null;
	private result: string[] | null = null;
	private resolver!: (v: string[] | null) => void;

	constructor(
		app: App,
		private session: SftpSession,
		private root: string,
		private mode: SyncMode,
		private selected: string[],
		private isIgnoredName: (name: string) => boolean,
	) {
		super(app);
	}

	ask(): Promise<string[] | null> {
		return new Promise((resolve) => {
			this.resolver = resolve;
			this.open();
		});
	}

	onOpen(): void {
		this.modalEl.addClass("ssh-remote-picker-modal");
		this.titleEl.setText(this.mode === "include" ? "Choose folders to sync" : "Choose folders to leave out of sync");
		this.contentEl.createDiv({ cls: "ssh-tree-root", text: this.root });
		const body = this.contentEl.createDiv({ cls: "ssh-tree-body" });
		this.tree = createFolderTree(body, {
			mode: this.mode,
			selected: this.selected,
			onChange: () => undefined,
			listFolders: async (dirRel) => {
				const entries = await this.session.readdir(posix.join(this.root, dirRel));
				return entries.filter((e) => e.isDir && !this.isIgnoredName(e.name)).map((e) => e.name);
			},
		});
		const footer = this.contentEl.createDiv({ cls: "modal-button-container" });
		footer.createEl("button", { text: "Cancel" }).onclick = () => this.close();
		footer.createEl("button", { text: "Save", cls: "mod-cta" }).onclick = () => {
			this.result = this.tree?.selected() ?? this.selected;
			this.close();
		};
	}

	onClose(): void {
		this.contentEl.empty();
		this.resolver(this.result);
	}
}
