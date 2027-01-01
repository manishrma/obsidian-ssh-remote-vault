import { App, Modal } from "obsidian";
import { MergePane, createMergePane } from "./mergeView";

export type MergeOutcome = { kind: "remote" } | { kind: "local" } | { kind: "merged"; text: string } | { kind: "skip" };

export interface MergeModalInput {
	/** Vault path of the file, shown as the heading. */
	path: string;
	/** Why the window opened (conflict while pulling, conflict while pushing, manual compare). */
	reason: string;
	/** Line endings must already be normalised to \n. */
	localText: string;
	remoteText: string;
}

/**
 * Full-size side-by-side compare and merge window.
 * Left: remote copy (read-only). Right: editable result that starts as the local copy.
 * "Save and sync" resolves with whichever of remote / local / merged the result text amounts to.
 * "Keep mine and upload" always resolves with the local version, ignoring any edits in the result pane.
 */
export class MergeModal extends Modal {
	private pane: MergePane | null = null;
	private outcome: MergeOutcome = { kind: "skip" };
	private resolver!: (o: MergeOutcome) => void;

	constructor(app: App, private input: MergeModalInput) {
		super(app);
	}

	ask(): Promise<MergeOutcome> {
		return new Promise((resolve) => {
			this.resolver = resolve;
			this.open();
		});
	}

	onOpen(): void {
		this.modalEl.addClass("ssh-remote-merge-modal");
		this.titleEl.setText("Compare and merge");

		this.contentEl.createDiv({ cls: "ssh-merge-path", text: this.input.path });
		this.contentEl.createDiv({ cls: "ssh-merge-reason", text: this.input.reason });

		const body = this.contentEl.createDiv({ cls: "ssh-merge-body" });
		this.pane = createMergePane(body, { remoteText: this.input.remoteText, localText: this.input.localText });

		const footer = this.contentEl.createDiv({ cls: "modal-button-container ssh-merge-footer" });
		const skip = footer.createEl("button", { text: "Skip for now" });
		skip.onclick = () => this.close();
		const keep = footer.createEl("button", { text: "Keep mine and upload" });
		keep.setAttr("aria-label", "Ignore the remote changes: keep your local version as it was and upload it over the remote copy");
		keep.onclick = () => {
			this.outcome = { kind: "local" };
			this.close();
		};
		const save = footer.createEl("button", { text: "Save and sync", cls: "mod-cta" });
		save.onclick = () => {
			const text = this.pane?.result() ?? "";
			if (text === this.input.remoteText) this.outcome = { kind: "remote" };
			else if (text === this.input.localText) this.outcome = { kind: "local" };
			else this.outcome = { kind: "merged", text };
			this.close();
		};
	}

	onClose(): void {
		this.pane?.destroy();
		this.pane = null;
		this.contentEl.empty();
		this.resolver(this.outcome);
	}
}
