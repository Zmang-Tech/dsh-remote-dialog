# dsh-remote-dialog

Remote SSH workspaces for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

Add a directory on a remote Linux or macOS machine as a Workspace. The agent then
reads and writes files, runs shell commands, tests, builds and package managers on
that machine, while the conversation continues in the DSH Web UI. Type `@` in the
composer to reference remote files and folders. Conversation logs are mirrored to
`<remote-directory>/.dsh/sessions` and restored the next time the workspace is
opened.

Author: [Zmang-Tech](https://github.com/Zmang-Tech) · License: Apache-2.0

## Screenshots

### Add a remote workspace

![Add remote workspace dialog](images/add-remote-dialog.png)

The **Add workspace** action now offers **Remote workspace** and **Local
workspace**. The remote form connects over SSH, records the host-key fingerprint,
and lets you browse to the project directory. Previously saved remote
workspaces are listed with **Use** and **Remove** actions. Removing a remote
workspace deletes only the workspace registration; remote files and conversation
logs are retained.

### Remote files in the composer

![Remote @ menu listing files from a remote workspace](images/remote-mentions.png)

In a remote Session, type `@` to open the remote group. Rows list the remote
workspace's files and folders with the same interaction as local mentions:
folders drill down with Tab or the row chevron (with a breadcrumb back to the
workspace root), and picks are sent as absolute `@path` references. The remote
workspace itself appears in the picker next to local projects.

### Plugin detail

![Remote workspace plugin detail page](images/plugin-detail.png)

The plugin appears in **Plugins** with its title, version, description, icon and
enable switch. The detail page is generated from the package documentation.

## Features

- **Add remote workspace** in the workspace picker: choose **Remote workspace**,
  enter the SSH host, port, user and authentication, browse remote directories,
  and attach one as a workspace.
- **Remote command and file tools**: the agent gets a `remote_workspace` tool with
  `exec`, `read`, `write`, `edit`, `list`, `glob`, `grep`, `mkdir`, `remove`,
  `move`, `stat`, `sync`, and `status` actions. Relative paths resolve against the
  remote workspace root.
- **Correct tool routing**: in a remote Session the local `read`, `write`, `edit`,
  `apply_patch`, `glob`, `grep`, `read_image`, `bash`, `pwsh`, local editor
  (`str_replace_editor`), `terminal_*`, and document tools are denied with a clear
  message, so the agent cannot silently operate on the local placeholder path.
- **Remote `@` mentions**: the composer `@` menu lists files and folders from the
  current remote workspace with the same interaction as local mentions: rows show
  the entry name and its parent directory, a folder row drills into the next level
  (Tab or the row chevron, with a breadcrumb header), and picked references are
  sent as absolute `@path` text for the remote machine.
- **Remote conversation logs**: after each completed turn the local session log is
  mirrored to `<remote>/.dsh/sessions/`. On startup and when a workspace is added,
  mirrored logs are imported into the local session store, so the conversations
  appear under the remote workspace again.
- **Edit connection**: every saved workspace has an **Edit connection** action.
  Change the host/IP, port, username, remote directory or authentication without
  losing the workspace, its local placeholder or its Sessions. The new target is
  validated before anything is saved; the host key is re-pinned for the new
  target, running Agents are interrupted once, and the old connection's retry
  window and caches are discarded. Passwords and key passphrases are used only
  for that validation and are never written to disk.
- **DSH-side deletion is reconciled**: deleting a remote workspace through DSH's
  own sidebar action removes only the DSH Workspace registration, so its saved
  connection is marked **Detached** and startup will not silently re-create the
  workspace. DSH keeps the Session logs and shows them under **Ungrouped**;
  **Use** on the saved row re-registers the placeholder and reattaches those
  local Sessions without waiting for SSH. The plugin's own **Remove** action
  deletes the saved connection too, while also keeping the Session logs (DSH
  shows them under Ungrouped as well).
- **DSH 0.4 workspace environments**: the plugin works with the version 3
  workspace domain. A saved placeholder is matched against any folder in the
  Workspace's environment, and Session resolution prefers DSH's workspace
  membership (`sessionIds`) before falling back to the Session `cwd`. Editing a
  Workspace's folders or main folder in DSH's Edit workspace dialog therefore
  keeps the same Workspace registration and remote mapping. The Edit workspace
  dialog's **Add folder** action continues to use the shipped local picker;
  remote directories are attached through this plugin's **Add workspace** flow.
- **Connection-loss recovery**: if the SSH transport drops while a Session is
  running, the plugin immediately interrupts the active Session (including
  subagents), retries the connection for up to 10 seconds, and otherwise shows a
  conversation banner ("Remote connection lost. Please reconnect.") with a
  **Reconnect** button. The banner also shows the last connection error; wrong
  credentials or a changed host key stop retrying immediately. SSH transport
  errors no longer crash the DSH host process.
- **Passwords are never stored**: setup uses the password (or existing key) once
  to install the plugin's generated Ed25519 public key; later connections use that
  key. The private key stays in the DSH profile data directory.
- **Registration retries**: installing or updating a plugin recomposes the Host
  profile and its workspace services can be briefly unavailable. The pick flow
  waits for the workspace service to reappear and retries transient `gateway/*`
  failures with exponential backoff for up to 25 seconds, so DSH's folder-error
  modal does not appear after an installation. A persistent failure is reported
  in the plugin's own dialog.
- **No duplicate session artifacts**: a re-added workspace at a changed endpoint
  does not copy a remote session already present under another workspace's
  placeholder. That duplicate used to make DSH's session listing fail and leave
  the workspace service permanently unavailable. Startup also detects duplicates
  left by older versions and moves the extra copies to
  `$DSH_HOME/remote-dialog/quarantine/` (nothing is deleted); `GET
  /api/remote-dialog/health` and `POST /api/remote-dialog/repair` expose the same
  diagnostics and repair on demand.
- **Bilingual UI and docs**: Chinese and English dictionaries and READMEs.

## Requirements

- DSH `0.4.0-rc.1` or a compatible `0.4.x` release.
- Node.js 24 or newer for the Host runtime (the DSH desktop runtime already
  provides this).
- Local OpenSSH tools, especially `ssh-keygen`, on the machine running DSH.
  (`ssh` itself is not required by the plugin; it talks SSH through `ssh2`.)
- A remote Linux or macOS host running an SSH server with SFTP enabled.
  Native Windows remotes are not supported by this release (the remote fact
  probe and `.dsh` paths assume a POSIX shell).
- The remote user must be able to write the selected directory and `~/.ssh/authorized_keys`.

## Install

### From npm

```bash
dsh plugin install dsh-remote-dialog
```

or use **Plugins → Add plugin** and enter `dsh-remote-dialog`.

### From a local checkout

```bash
npm install
```

Then use **Plugins → Add plugin → local directory** and select this package
directory. Enable the **Remote workspace** row if it is not enabled.

After installation, reload the Web UI once so the new client module is loaded.

## Usage

1. Open the workspace sidebar and click **Add workspace**.
2. Choose **Remote workspace**.
3. Enter host, port, username, and a password or private-key path, then click
   **Connect**. The first connection records the host-key fingerprint.
4. Browse to the remote project directory and click **Use this directory**.
5. The page reloads; the remote workspace appears in the sidebar. Start a new
   Session in it and ask the agent to read code, run tests, or build the project.
6. Type `@` in the composer to reference remote files; folders can be drilled
   into with Tab or the row chevron.

If the remote host's IP, username or directory changes later, open **Add
workspace → Remote workspace** and click **Edit connection** on the saved row
instead of removing and re-adding it. The workspace id, local placeholder and
Sessions stay the same, so the existing conversation history continues under
the updated connection.

Deleting a remote workspace from DSH's own sidebar keeps its Session logs and
moves them under **Ungrouped** (DSH's workspace-delete semantics). The plugin
marks the saved connection **Detached** instead of recreating the workspace on
the next start. Open **Add workspace → Remote workspace**, find the saved row
and click **Use** to re-register the workspace and bring its Sessions back under
it. To delete the saved connection as well, use **Remove** in that dialog.

The plugin writes `<remote>/.dsh/` with:

```text
.dsh/
  README.md
  remote-dialog.json
  sessions/
    <session-id>.jsonl.zstd
```

## How it works

- The Host plugin stores workspace records in `$DSH_HOME/remote-dialog/`.
  Each workspace has a local placeholder directory under
  `$DSH_HOME/remote-dialog/workspaces/<id>/`. The DSH workspace registry points
  at that placeholder; it is never used for project files.
- SSH and SFTP are provided by [`ssh2`](https://github.com/mscdex/ssh2). One
  connection is pooled per remote workspace.
- The `remote_workspace` tool is registered globally and resolves the calling
  Session's workspace from its stored `cwd`. A system-prompt section injects the
  remote host and directory only for Sessions attached to a remote workspace.
- A tool guard denies the local file and shell tools in those Sessions.
- After `turn/end`, a debounced job copies the local session artifact to the
  remote `.dsh/sessions/` folder. On startup the plugin lists that folder, imports
  missing logs into the local session store (rewriting the header `cwd` to the
  local placeholder), and attaches the sessions to the workspace. A session id
  is only ever stored under one local project directory: if the same remote log
  is already present under another workspace's placeholder, the import keeps the
  existing copy and attaches nothing to the new workspace. This is what keeps
  DSH's session listing valid and `workspaceController` available.
- Startup runs a local duplicate-session scan and quarantine before the
  workspace restore. Extra copies are moved (not removed) to
  `$DSH_HOME/remote-dialog/quarantine/<timestamp>/`, and a backup of
  `storages/workspace.json` is written before duplicate session claims are
  removed from it.

## Limitations

- The right-hand file tree, terminal panel and diff view continue to show local
  paths. Use the `remote_workspace` tool or the `@` menu for remote files.
- Remote operations require POSIX shell and SFTP; native Windows remotes are not
  supported in v1.
- Conversation mirroring is a snapshot after each turn, not a byte-for-byte
  real-time replica. A crash in the middle of a turn can lose that turn's remote
  copy; the local log remains authoritative.
- Imported logs are merged by session id; an existing local session is never
  overwritten. Delete the local session artifact to force a re-import.
- A remote workspace needs a reachable SSH host at DSH startup for best results;
  an unreachable host is reported in the Host log and can be retried by opening
  the workspace picker and using **Use** on the saved workspace after the host is
  reachable.
- The first observed host key is pinned in the plugin data directory. To point a
  workspace at a new host or a reinstalled server, use **Edit connection**: it
  re-pins the key observed for the new target and keeps the workspace id.
- After the startup quarantine repaired a previously poisoned session store,
  restart DSH once if its workspace service had already failed to initialise
  during that boot.
- File uploads and attachments are not automatically copied to the remote host.
  Use `remote_workspace action=write` or `action=exec` for transfer operations.

## Troubleshooting

- **Remote actions fail right after updating the plugin** with
  `plugin-internal-error` or `ssh-module-invalid`: the DSH host process kept an
  invalid `ssh2` binding from the hot reload. The plugin resolves `ssh2`
  defensively (wrapped ESM defaults and a CommonJS fallback), re-reads `ssh2`
  when the cached module was only partially initialized during an in-place
  install, retries the startup self-check for up to about 10 seconds and refuses
  activation with that message instead of failing every action; restart DSH to
  reload the plugin cleanly if the self-check keeps reporting it.
- `remote_workspace action=status` includes `ssh: { "ok": true }` when the SSH
  client module is healthy. Locally failing operations are reported as
  `plugin-internal-error` with the original error name and a restart hint, while
  network, authentication, host-key and SFTP problems keep their own codes
  (`ssh-auth-failed`, `ssh-unreachable`, `ssh-timeout`, `sftp-failed`, ...).
- Reloading the plugin closes pooled SSH connections and marks the old pool
  stale; a request still running on the previous generation fails with
  `plugin-reloaded` and can simply be retried.
- **The remote host dies while a Session is running**: DSH no longer crashes on
  the ssh2 transport error. The active Session (and its subagents) is interrupted
  immediately, the connection is retried for up to 10 seconds, and the
  conversation shows a notice: first "Reconnecting…", then "Remote connection
  lost. Please reconnect." with a **Reconnect** button. After reconnecting,
  resend the message that was interrupted.
- **Updating the plugin in place**: the Host fix takes effect as soon as the
  plugin reloads, but DSH keeps the browser boot graph of the running window. If
  the conversation notice or other UI changes do not appear after an update,
  reload the window or restart DSH once so the updated browser half loads.
- **`workspace create failed: gateway/service-unavailable ... "workspaceController"
  is unavailable` for both local and remote workspaces**: in older versions this
  came from duplicate JSONL session ids created when a remote workspace was
  removed and re-added at a new endpoint. The plugin now prevents that import,
  and automatically quarantines existing duplicates at startup. You can check
  `GET /api/remote-dialog/health` and run `POST /api/remote-dialog/repair`
  manually; both report what was moved. Restart DSH once afterwards if the
  service had already failed during the current boot. Quarantined files remain
  under `$DSH_HOME/remote-dialog/quarantine/`.
- **A gateway/service-unavailable error right after installing or updating**:
  the client now waits for the workspace service to reappear and retries for up
  to about 25 seconds. If it still fails, wait a moment and click the action
  again; nothing was registered twice.
- **The conversation moved to "Ungrouped" after deleting a remote workspace**:
  DSH keeps Session logs when a Workspace registration is removed, so they are
  listed under its ungrouped bucket. The files are intact. Open **Add workspace
  → Remote workspace**; the saved connection is marked **Detached** and **Use**
  re-registers its placeholder and reattaches the Sessions (no SSH connection is
  needed for that click). A deleted workspace is not recreated at startup until
  you use it again.

## Configuration

The plugin currently has no user-editable Host config. Runtime defaults:

| Item | Default |
| --- | --- |
| Data directory | `$DSH_HOME/remote-dialog` |
| Session root | `$DSH_HOME/sessions` |
| Connect timeout | 20 s |
| Command timeout | 120 s |
| Read cap | 1 MiB |

`$DSH_HOME` defaults to `~/.dsh`.

## Development

```bash
npm install
npm test          # node:test unit tests
npm run check     # syntax, manifest, locale, and package checks
npm run build:zip # dist/dsh-remote-dialog-v1.3.0.zip
```

The package is a DSH bundle: `cordis.patch.yml` inserts the Host row, and
`dsh.client` in `package.json` loads `client.js` in the Web UI.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
