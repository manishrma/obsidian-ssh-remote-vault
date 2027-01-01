// Stand-in for the "obsidian" module so plugin code can run in plain Node.
class TAbstractFile { constructor(p) { this.path = p; this.name = String(p).split("/").pop(); } }
class TFile extends TAbstractFile { constructor(p) { super(p); this.stat = { ctime: 0, mtime: 0, size: 0 }; } }
class Modal {
	constructor(app) {
		this.app = app;
		this.contentEl = { empty() {}, createEl() { return { setText() {}, onclick: null }; }, createDiv() { return { createEl() { return {}; } }; } };
		this.titleEl = { setText() {} };
		this.modalEl = { addClass() {} };
	}
	// Tests decide what the "user" picks: the hook sets fields on the modal, then it closes itself.
	open() { if (globalThis.__modalHook) globalThis.__modalHook(this); this.onClose(); }
	close() {}
}
class Notice { constructor(m) { Notice.log.push(String(m)); } }
Notice.log = [];
class Plugin {
	constructor(app, manifest) { this.app = app; this.manifest = manifest; this._data = null; this.commands = {}; this.intervals = []; }
	async loadData() { return this._data; }
	async saveData(d) { this._data = JSON.parse(JSON.stringify(d)); }
	addStatusBarItem() { return { setText() {}, setAttr() {}, addClass() {} }; }
	registerView() {} addRibbonIcon() {} addSettingTab() {} registerEvent() {}
	addCommand(c) { this.commands[c.id] = c; }
	registerInterval(id) { this.intervals.push(id); return id; }
}
class ItemView { constructor(leaf) { this.leaf = leaf; } }
class PluginSettingTab { constructor(app, plugin) { this.app = app; this.plugin = plugin; } update() {} }
class WorkspaceLeaf {}
module.exports = {
	TAbstractFile, TFile, Modal, Notice, Plugin, ItemView, PluginSettingTab, WorkspaceLeaf, apiVersion: "stub",
	debounce: (fn) => (...a) => fn(...a),
	normalizePath: (p) => p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/|\/$/g, ""),
	setIcon() {},
};
