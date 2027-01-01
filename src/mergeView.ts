import { EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { MergeView, goToNextChunk, goToPreviousChunk } from "@codemirror/merge";

export interface MergePaneOptions {
	/** Text on the remote machine (left, read-only). */
	remoteText: string;
	/** Text in the local vault (right, editable, becomes the merged result). */
	localText: string;
	/** Called whenever the number of differences or the result text changes. */
	onChange?: () => void;
}

export interface MergePane {
	/** Merged result as currently shown in the right pane. */
	result(): string;
	changeCount(): number;
	next(): void;
	previous(): void;
	takeAllRemote(): void;
	resetToLocal(): void;
	setCollapseUnchanged(on: boolean): void;
	destroy(): void;
}

/**
 * Builds the Meld-style layout (toolbar, column titles, two aligned panes with per-change
 * copy arrows) inside `parent`. Kept free of Obsidian imports so it can be previewed in a plain browser.
 */
export function createMergePane(parent: HTMLElement, opts: MergePaneOptions): MergePane {
	const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string, into: HTMLElement = parent) => {
		const e = into.createEl(tag, { cls });
		if (text) e.textContent = text;
		return e;
	};

	const bar = el("div", "ssh-merge-toolbar");
	const mkBtn = (label: string, title: string, fn: () => void) => {
		const b = el("button", "ssh-merge-btn", label, bar);
		b.title = title;
		b.setAttribute("aria-label", title);
		b.addEventListener("click", fn);
		return b;
	};

	const prev = mkBtn("\u2191 Previous", "Jump to the previous difference", () => pane.previous());
	const next = mkBtn("\u2193 Next", "Jump to the next difference", () => pane.next());
	const count = el("span", "ssh-merge-count", "", bar);
	el("span", "ssh-merge-spacer", "", bar);
	mkBtn("Take all remote", "Replace the result with the remote version", () => pane.takeAllRemote());
	mkBtn("Reset to local", "Discard merge edits and restore your local version", () => pane.resetToLocal());
	const collapseLabel = el("label", "ssh-merge-check", "", bar);
	const collapseBox = collapseLabel.createEl("input", { type: "checkbox" });
	collapseBox.checked = true;
	collapseLabel.appendText(" Hide unchanged lines");

	const titles = el("div", "ssh-merge-titles");
	el("div", "ssh-merge-title ssh-merge-title-remote", "Remote (server) - read only", titles);
	el("div", "ssh-merge-title ssh-merge-title-local", "Result - starts as your local copy, editable", titles);

	const host = el("div", "ssh-merge-host");

	const dark = activeDocument.body.classList.contains("theme-dark");
	const base = [EditorView.lineWrapping, EditorView.darkTheme.of(dark), EditorView.contentAttributes.of({ spellcheck: "false" })];
	const notify = () => {
		// MergeView recomputes its chunk list while handling the update; read it afterwards.
		window.setTimeout(() => {
			refreshCount();
			opts.onChange?.();
		}, 0);
	};

	const collapse = { margin: 3, minSize: 6 };
	const view = new MergeView({
		parent: host,
		a: { doc: opts.remoteText, extensions: [...base, EditorState.readOnly.of(true), EditorView.editable.of(false)] },
		b: {
			doc: opts.localText,
			extensions: [
				...base,
				history(),
				keymap.of([...defaultKeymap, ...historyKeymap]),
				EditorView.updateListener.of((u) => u.docChanged && notify()),
			],
		},
		orientation: "a-b",
		revertControls: "a-to-b", // arrow copies a change from the remote pane into the result
		highlightChanges: true,
		gutter: true,
		collapseUnchanged: collapse,
	});

	function refreshCount(): void {
		const n = view.chunks.length;
		count.textContent = n === 0 ? "No differences" : n === 1 ? "1 difference" : `${n} differences`;
		count.classList.toggle("is-identical", n === 0);
		(prev).disabled = n === 0;
		(next).disabled = n === 0;
	}

	const replaceResult = (text: string) =>
		view.b.dispatch({ changes: { from: 0, to: view.b.state.doc.length, insert: text }, userEvent: "input" });

	collapseBox.addEventListener("change", () => pane.setCollapseUnchanged(collapseBox.checked));

	const pane: MergePane = {
		result: () => view.b.state.doc.toString(),
		changeCount: () => view.chunks.length,
		next: () => {
			goToNextChunk(view.b);
			view.b.focus();
		},
		previous: () => {
			goToPreviousChunk(view.b);
			view.b.focus();
		},
		takeAllRemote: () => replaceResult(view.a.state.doc.toString()),
		resetToLocal: () => replaceResult(opts.localText),
		setCollapseUnchanged: (on) => view.reconfigure({ collapseUnchanged: on ? collapse : undefined }),
		destroy: () => view.destroy(),
	};

	refreshCount();
	return pane;
}
