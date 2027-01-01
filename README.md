# SSH Remote Vault

Browse and edit notes that live on another machine over SSH, using the key you already use for `ssh`. Conflicts open in a side-by-side compare and merge window, similar to Meld.

Desktop only. Requires Obsidian 1.13.2 or later.

## Quick start: build from source

You need Node.js 20 or newer (`node -v`) and a vault that has been opened in Obsidian once.

```bash
git clone https://github.com/manishrma/obsidian-ssh-remote-vault.git
cd obsidian-ssh-remote-vault
npm ci                                                # install exact dependency versions
npm run build                                         # type-check and write main.js
npm test                                              # optional: run the test suite
npm run install-plugin -- "/path/to/your/vault"       # copy the plugin into the vault
```

Then in Obsidian: Settings > Community plugins, press reload next to **Installed plugins**, and switch on **SSH Remote Vault**.

To install on another computer without building there, copy `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/ssh-remote-vault/` on that computer. The full guide, with troubleshooting, is in [Build and install](#build-and-install).

## How to use

![Setting up SSH Remote Vault, opening a remote note, editing it, and resolving a conflict](docs/how-to-clip.gif)

The clip shows the whole flow: enter the host, trust its fingerprint, open the **Remote files** panel, edit a note (it uploads by itself), resolve a conflict in the compare window, and pull everything. The plugin's settings page links here under **Getting started**.

## How it works

Obsidian can only open a vault that is a local folder, and its search, links, graph and other plugins all depend on that. This plugin therefore keeps a synced mirror of a remote folder inside your vault, instead of trying to mount a remote filesystem:

- The **Remote files** side panel lists the remote folder over SFTP, one folder at a time.
- Clicking a file downloads it into a mirror folder in your vault (default `Remote/`, or the vault's top level in whole-vault mode) and opens it. From then on it is a normal note.
- Edits are uploaded about 1.5 seconds after you stop typing.
- The plugin syncs automatically when Obsidian starts and every 5 minutes while it is open. **Pull everything from remote** does it on demand. See [When changes sync](#when-changes-sync).
- Nothing is installed on the remote machine. It only needs the standard `sftp` subsystem of `sshd`.

## Compare and merge

Whenever a file differs on both sides, or when you run **Compare current file with remote**, a full-size window opens:

- Left pane: the remote copy, read-only.
- Right pane: the result, starting as your local copy and fully editable.
- Changed lines are highlighted on both sides, with the exact changed words marked inside each line.
- The arrow between the panes on every change copies that change from the remote side into the result. For a line that exists only locally, the arrow removes it from the result.
- **Previous** and **Next** jump between differences, and the counter shows how many remain.
- **Take all remote**, **Reset to local**, and **Hide unchanged lines** are in the toolbar. Undo works in the result pane.
- **Save and sync** writes the result into your vault and uploads it. **Keep mine and upload** ignores the remote changes and uploads your local version as it was, over the remote copy. **Skip for now** changes nothing.

Binary files and files over 2 MB cannot be shown as text, so they get a simple choice between the remote and local version.

## Setup

1. Install the plugin (see below) and enable it.
2. Open Settings > SSH Remote Vault.
3. Fill in:

| Setting | What to enter |
|---|---|
| Host | Hostname, IP, or a `Host` alias from your SSH config file. An alias also supplies the port, user and key. |
| Port, Username, Private key path | Leave empty to inherit from your SSH config, or use the defaults: port 22, your local user, and the first of `id_ed25519`, `id_ecdsa`, `id_rsa` in `~/.ssh`. |
| Key passphrase | Only for encrypted keys. Kept in Obsidian's secret storage, not in the plugin's data file. |
| Use SSH agent | Authenticate through the agent socket (`SSH_AUTH_SOCK`, or the Windows OpenSSH agent pipe). |
| Remote folder | The folder that holds the notes, for example `~/notes`. A leading `~` is the remote home directory. |
| Where remote files go | **A separate folder in this vault** (the default) keeps server notes in the folder below, apart from your own notes. **The whole vault** mirrors the remote folder 1:1 onto this vault: `Work/a.md` on the server is `Work/a.md` here. In that mode, notes already in the vault are uploaded to the server, so start with an empty vault. The vault's `.obsidian` folder and other hidden files are never synced. The experimental live mount only works with a separate folder. |
| Local mirror folder | A folder inside this vault, default `Remote`. Only used with a separate folder. |
| Which folders to sync, Folders | Leave at the default to sync everything, or choose folders. See below. |

4. Press the host key button. The first time, the plugin shows the server's fingerprint. Compare it with the output of `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the remote machine, then choose **Trust and pin**. Connections are refused if the key later changes.

Commands are available from the command palette: open the remote explorer, pull everything, push pending changes, push or re-download the current file, compare the current file with the remote, and disconnect.

## When changes sync

Sync works both ways, but the two directions are triggered differently:

| What happened | Where it goes | When |
|---|---|---|
| You edit or create a note on this computer | To the server | About 1.5 seconds after you stop typing, while Obsidian is open |
| You rename a note on this computer | To the server | Same |
| A note is edited or created on the server | To this computer | When Obsidian starts, every 5 minutes while it is open, and whenever you run **Pull everything from remote**. Not instantly |
| You edited or created notes here while Obsidian was closed | To the server | At the next sync, which runs when Obsidian starts |
| The same note changed on both sides | Compare and merge window | At the next sync, or the next upload of that note |
| A note is deleted on one side | Nowhere by default | Turn on **Propagate deletes to the remote** to send deletions from this computer to the server. Deletions on the server are never copied here |

Server changes arrive by polling, because the plugin runs only on this computer and the server cannot tell it when something changed. For faster updates, shorten **Auto-pull interval** in the settings (a minute or two is fine), or run **Pull everything from remote** when you want the latest. Both settings, and **Pull when Obsidian starts**, are in Settings > SSH Remote Vault > Sync.

If Obsidian also runs on the server, it sees the plugin's uploads as ordinary file changes and refreshes them like any other edit.

## Choosing which folders sync

By default every folder under the remote folder syncs. To change that, open Settings > SSH Remote Vault > Sync.

- **Sync everything except the listed folders** (default). Good for keeping a few private or huge folders out.
- **Sync only the listed folders.** Good when you only need a few folders on this computer. With an empty list nothing syncs.

Fill the **Folders** box with one folder per line, relative to the remote folder:

```
Private
Work/Clients
```

A folder covers everything inside it. `Work/Clients` does not affect `Work/Other`, and `Private` does not match `PrivateStuff`.

Or press **Choose folders from the server**, which opens a tree of the remote folder. Tick a folder to add it to the list. Folders inside a ticked folder are shown ticked and locked, since the ticked folder already covers them.

How it behaves:

- The setting belongs to this computer. If you run the plugin on several computers, each keeps its own selection.
- Folders that do not sync are never even listed on the server during a pull, so large excluded folders cost nothing.
- Pull, push, rename, delete propagation and **Open** all follow the same rule. In the Remote files panel, folders and files that are not synced are dimmed, and opening one explains why it does not open.
- Moving a note from a synced folder into a not-synced folder leaves the server copy alone. Moving one into a synced folder uploads it.
- Changing the selection does not delete anything. Copies that were already downloaded stay in your vault, they just stop syncing.
- In "only the listed folders" mode, files sitting directly in the remote folder (outside any listed folder) do not sync.
- Hidden folders such as `.git` and the names in **Ignored names** never sync, whatever the selection.

## Sync rules

- After each sync the plugin remembers the remote modification time and size and the local modification time of every file.
- Remote changed, local untouched: the local file is replaced.
- Both changed, or the file already exists on both sides with different content: the compare and merge window opens. Nothing is overwritten silently.
- Renames inside the mirror folder are renamed on the remote as well.
- Deletes are not sent to the remote unless you turn on **Propagate deletes to the remote**. With it off, a file you delete locally comes back on the next pull.
- Files removed on the remote are not deleted locally.
- Only the listed extensions are synced (default: md, canvas, base, common image types, pdf, txt). Hidden files and folders, and the names in **Ignored names**, are skipped. The folder selection above narrows this further.

## Privacy and disclosures

- **Network use.** The plugin connects over SSH to the single server you configure, and to nothing else. It sends and receives your notes and directory listings through that connection. It has no telemetry, no analytics, no ads and no update mechanism of its own.
- **Files outside your vault.** To authenticate, the plugin reads your SSH private key (the path you set, or a default key in `~/.ssh`) and your SSH client configuration file (`~/.ssh/config`) to resolve host aliases. Both are read locally and only to open the connection. Nothing from them is stored or sent anywhere other than the SSH handshake with your server.
- **Credentials.** A key passphrase, if you enter one, is stored in Obsidian's secret storage. The plugin's data file holds the host, the pinned host fingerprint and the sync state of your files, and never a private key or passphrase.
- **Account or payment.** None. The plugin is free and needs no account.
- **Host key verification.** The server's fingerprint is pinned the first time you trust it, and connections to any other key are refused.

## Build and install

### What runs where

There are two computers. Call the one that **holds the notes** the *server*, and the one you **sit at and read the notes on** the *client*.

| | Server (holds the notes) | Client (where you use Obsidian) |
|---|---|---|
| This plugin | **Not needed** | **Install here, only here** |
| Obsidian | Optional. If it runs there too, it just edits the same files as usual | Required |
| SSH | An SSH server running (`sshd`, with SFTP, which is on by default) | An SSH client (built into macOS, Linux and current Windows) |
| SSH key | The **public** key, in `~/.ssh/authorized_keys` | The **private** key, in `~/.ssh/` |

So the plugin goes on one computer only, and the key pair is set up once: private half on the client, public half on the server. Nothing is installed on the server, and the server never needs a key that lets it connect back to the client.

If you can already open a terminal on the client and run `ssh user@server` without typing a password, the key setup is finished. The plugin uses that same key.

Turning on the SSH server, if it is not already on:

- **macOS server:** System Settings > General > Sharing > Remote Login.
- **Linux server:** install and start `openssh-server`.
- **Windows server:** Settings > Apps > Optional features > OpenSSH Server, then start the service.

If Obsidian also runs on the server, leave it alone. The plugin reads and writes the same files over SSH, and when both sides have changed the same note, the compare and merge window on the client lets you pick.

Check from the client that this works, with no password prompt:

```bash
ssh user@server
```

### 1. Install the tools

- **Node.js 20 or newer** (it includes `npm`). Check with `node -v`.
- **Obsidian 1.13.2 or newer**, desktop version.
- **git**, only if you clone the repository instead of unzipping the source archive.

### 2. Get the source

```bash
git clone https://github.com/manishrma/obsidian-ssh-remote-vault.git
cd obsidian-ssh-remote-vault
```

Or unzip `obsidian-ssh-remote-vault-source.zip` and open a terminal in the unzipped folder.

### 3. Build

```bash
npm install
npm run build
```

`npm run build` type-checks the code and writes `main.js` next to `manifest.json` and `styles.css`. Those three files are the whole plugin.

### 4. Install into a vault

Pick the vault you will read the notes in. It must already have been opened in Obsidian once, so that it has a `.obsidian` folder.

**Easiest: the install script.** It copies the three files into the right place, creating the folder if needed, and builds first if `main.js` is missing.

```bash
npm run install-plugin -- "/path/to/your/vault"
```

Use the full path to the vault folder, in quotes if it contains spaces. Examples: `"~/Documents/My Vault"` on macOS and Linux, `"C:\Users\you\Documents\My Vault"` on Windows.

**Or copy the files yourself.** Create the folder `<your vault>/.obsidian/plugins/ssh-remote-vault/` and put `main.js`, `manifest.json` and `styles.css` inside it. The folder name must be exactly `ssh-remote-vault`. `.obsidian` is hidden: press Cmd+Shift+. in the macOS Finder, Ctrl+H in most Linux file managers, or turn on "Hidden items" in the Windows Explorer View menu.

### 5. Turn it on in Obsidian

1. Open Settings > Community plugins.
2. If it says Restricted mode is on, press **Turn on community plugins**.
3. Press the reload icon next to **Installed plugins**.
4. Switch on **SSH Remote Vault**.

### 6. Connect

1. Open Settings > SSH Remote Vault.
2. Enter the host (or an alias from your SSH config), and the remote folder that holds the notes.
3. Press the host key button, compare the fingerprint with the server's, and trust it.
4. Optionally choose which folders sync (see below).
5. Run the command **Pull everything from remote**, or open the **Remote files** panel from the ribbon.

### Updating

```bash
git pull
npm install
npm run build
npm run install-plugin -- "/path/to/your/vault"
```

Then run the command **Reload app without saving**, or switch the plugin off and on.

### If something goes wrong

| Symptom | Fix |
|---|---|
| The plugin is not in the list | The folder must be `.obsidian/plugins/ssh-remote-vault/` and contain `main.js` and `manifest.json`. Press the reload icon next to Installed plugins. |
| It is listed but will not switch on | Open the developer console with Ctrl or Cmd + Shift + I and look for lines starting `[ssh-remote-vault]`. Check that Obsidian is 1.13.2 or newer. |
| `npm run build` fails on syntax it should know | Run `node -v`. Node older than 20 is the usual cause. |
| `npm install` cannot reach the registry | Corporate proxies need `npm config set proxy` and `https-proxy`, or a mirror via `npm config set registry`. |
| "Host key not trusted yet" | Press the host key button in settings and trust the fingerprint once. |
| "The server refused the login" | The message lists the user and keys that were tried. Run `ssh -G <host>` in a terminal to see what ssh itself would use. A passphrase-protected key needs its passphrase in settings or has to be loaded into ssh-agent. |
| "Host not found" for a name ending in `.local` | On macOS, lookups made inside Obsidian's plugin process can fail for `.local` names even when Terminal's ssh works. The plugin then asks macOS for the IPv4 address itself. If that also fails, use the IP address as `HostName`. |
| Nothing syncs | Check the folder selection: in "only the listed folders" mode an empty list syncs nothing. |

## Develop

```bash
npm install
npm run dev      # rebuilds main.js on every change
npm run lint     # the same rules Obsidian's automated review applies
npm run build    # type-check and production bundle
npm run install-plugin -- "/path/to/vault"   # copy the build into a vault
npm test         # SSH layer, live-mount adapter and probe, against an in-process test server
```

Copy or symlink this folder into `<vault>/.obsidian/plugins/ssh-remote-vault/`. After each build, run the "Reload app without saving" command. Open the developer console with Ctrl or Cmd + Shift + I; log lines start with `[ssh-remote-vault]`.

Source layout:

- `src/sftp.ts`: SSH connection, SSH config resolution, host key pinning, SFTP operations, reconnect.
- `src/main.ts`: settings, remote explorer, pull and push logic, vault event handlers.
- `src/mergeView.ts`: the side-by-side compare and merge component, built on `@codemirror/merge`.
- `src/mergeModal.ts`: the Obsidian window around it.
- `src/syncRules.ts`: which folders sync, and the walk that applies them.
- `src/folderTree.ts`, `src/folderPicker.ts`: the tick-a-folder dialog.
- `src/remoteAdapter.ts`, `src/probe.ts`: the experimental live remote folder and its probe.

Releasing is described in [RELEASING.md](RELEASING.md).

## Experimental: live remote folder

An opt-in mode (Settings > Experimental) that serves the mirror folder straight from the server instead of syncing it, so other plugins see it as part of the vault. It replaces the vault's file layer for that one folder, so use it only in a throwaway vault. See [docs/LIVE-MOUNT.md](docs/LIVE-MOUNT.md) for what it does, what is verified, and how to run the built-in probe that tests it in your own Obsidian.

## Known limits

- No `ProxyJump` or `ProxyCommand` support (bastion hosts) yet.
- Uploads write directly to the target file instead of a temporary file followed by a rename.
- Moving a whole folder from a not-synced area into a synced one may not upload its contents until the files are edited. Move or touch the files individually if you need them uploaded at once.
- Changes on the server are detected by modification time (whole seconds) and size. Two edits to the same note within one second that leave it the same length can be missed.
- Whole files are transferred, with no delta. This is fine for notes and slow for large attachments.
- The mirror lives in your local vault. If that vault is also synced by iCloud, Dropbox or Obsidian Sync, keep the mirror folder out of that sync so two sync systems do not fight over the same files.

## License

MIT. See [LICENSE](LICENSE).
