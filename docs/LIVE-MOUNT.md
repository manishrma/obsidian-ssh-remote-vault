# Live remote folder (experiment)

Goal: make a remote folder behave like a VS Code Remote-SSH workspace, so Obsidian and every other plugin read and write the server directly, with no sync step.

## Why this is hard in Obsidian and easy in VS Code

VS Code routes all file access through URI schemes. An extension (or the Remote-SSH extension) registers a file system provider for `vscode-remote://`, and the rest of the editor does not care where the bytes live. Remote-SSH also runs extensions on the server, so tools that need real files simply run there.

Obsidian has none of that:

- The public API gives plugins `Vault.adapter`, a plain property of type `DataAdapter` with 21 methods. There is no call to register a new storage backend, and nothing to say "this folder is remote".
- Obsidian builds its file index (the objects behind the file explorer, search, links, graph and backlinks) from that adapter at startup, before any plugin loads, and keeps it current from the adapter's own local file watcher. Nothing public lets a plugin tell the index "a file appeared".
- Many plugins bypass the adapter and use Node's `fs` or external programs on real paths from `getBasePath()` or `getFullPath()`. They cannot see a remote file.
- The app is closed-source and minified. Only the typings (`obsidian.d.ts`) and the sample plugin are public, so anything beyond the documented surface is guesswork that can break on any update.

## What this experiment does

`src/remoteAdapter.ts` wraps the real adapter in a proxy. Every call for a path under the mirror folder goes to the server over SFTP. Every other path, and every member the overlay does not take over (`getBasePath`, `getFullPath`, ...), goes to the original adapter. `adapter instanceof FileSystemAdapter` stays true.

Design points:

- Directory listings are cached for 5 seconds and also answer `stat` and `exists` for their children, so a cold index of a folder costs one listing per directory and no per-file stats.
- Writes create missing parent folders and invalidate the caches.
- "Trash" moves files into a hidden `.trash` folder in the remote root. Nothing is hard-deleted by accident.
- Files cannot be copied or moved as folders across the mount boundary; single files can.
- Images and PDFs: `getResourcePath` is synchronous, so it returns the URL of a local cache copy under `.ssh-remote-cache/` and downloads the file in the background. The first render of an embed can miss.
- Existing server files are added to the index with `registerInIndex`: while a path is being registered the overlay reports it as missing and ignores the write, so `vault.create` registers the file without uploading anything.

Turn it on under Settings > SSH Remote Vault > Experimental. Sync is paused while it is on.

## What has been verified, and what has not

Verified (automated, `npm test`):

- The overlay against a real SSH and SFTP server: listing, stat, read, write, append, process, rename, copy, remove, recursive rmdir, trash, moves across the boundary, caching, resource URLs, proxy pass-through and uninstall (16 checks).
- The probe's own logic, using a fake vault.

Not verified, because it needs the real app:

1. That Obsidian keeps using `vault.adapter` after it is replaced, instead of a reference captured at startup.
2. That `vault.create` registers an existing server file when `exists` reports false and `write` is ignored (the fake vault assumes this).
3. That the metadata cache, search and graph pick up remote files.
4. That rename, trash and the file explorer behave.
5. What the file index does with a mount folder at startup (the plugin loads after the first index, so remote files have to be registered each launch).

The **Experimental: run live mount probe** command answers 1 to 4 inside a real vault and gives a report you can copy.

## Running the probe

1. Use a throwaway vault and a test folder on the server, not your real notes.
2. Configure the connection, trust the host key, then switch on **Live remote folder**.
3. Run **Experimental: run live mount probe** from the command palette. It creates and removes files named `_probe-*` in the remote folder and never deletes a file that existed before.
4. Press **Copy report** and share it.
5. Optionally run **Experimental: index the remote folder in the vault** to register all existing server files, then check search, backlinks and the graph.

## Known gaps in any version of this approach

- No change notifications from the server. Edits made elsewhere need a polling watcher that emits the vault's events.
- Search and graph read every file at least once, so first use over a slow link is slow.
- Plugins that use Node `fs` or external tools on local paths do not work on the mount.
- It leans on behavior that is not part of the documented contract, so an Obsidian update can break it, and a community-directory review may flag replacing `vault.adapter`. If it proves worthwhile, ship it as an opt-in, off by default, or as a separate plugin.
