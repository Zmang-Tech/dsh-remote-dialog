# dsh-remote-dialog

Add a directory on an SSH machine as a DeepSeek Harness workspace. Project work
runs on the remote machine; the conversation and its history remain in DSH.

## Screenshots

**Add a remote workspace.** The Add workspace action offers both remote and
local directories; saved remote workspaces can be used, edited or removed.

![Add remote workspace dialog](../images/add-remote-dialog.png)

**Remote files in the composer.** Typing `@` in a remote Session lists the remote
workspace with the same interaction as local mentions: folder rows drill down with
Tab or the row chevron (with a breadcrumb back to the workspace root), and picks
are sent as absolute `@path` references.

![Remote @ menu listing files from a remote workspace](../images/remote-mentions.png)

**Plugin detail.** The Plugin Manager shows the bundle title, version, icon,
description and enable switch.

![Remote workspace plugin detail page](../images/plugin-detail.png)

## What the plugin adds

- A **Remote workspace** option in the sidebar, empty-state and Workspace-picker
  Add-workspace flows. DSH 0.4's Edit workspace **Add folder** hole stays with
  the shipped local directory picker.
- A `remote_workspace` agent tool for remote shell commands and file operations.
- A `@` reference source that lists files and directories in the current remote
  workspace.
- A system-prompt section and a tool guard that keep local file/shell tools out of
  remote Sessions.
- A conversation mirror under `<remote>/.dsh/sessions/`.

## Add a remote workspace

Open **Add workspace**, choose **Remote workspace**, enter the host and
credentials, connect, and browse to the directory. The first connection pins the
host key. The setup password or private key is used only to install the plugin's
generated public key; it is not stored.

The plugin creates a local placeholder directory under
`$DSH_HOME/remote-dialog/workspaces/<id>/`. The Workspace registry points at
that placeholder, while the Session's tool calls are routed by
`remote_workspace` to the real remote directory.

DSH 0.4 stores a Workspace's folders in its version 3 environment record. The
plugin matches its placeholder against any folder of that environment, and
resolves a Session's remote Workspace by DSH workspace membership (`sessionIds`)
first, falling back to the Session header's `cwd`. Editing a Workspace's folders
or main folder in DSH's Edit workspace dialog therefore keeps the same Workspace
registration and remote mapping. The Edit workspace dialog's **Add folder**
action uses DSH's shipped local directory picker; remote directories are
connected through the plugin's own **Add workspace** flow.

Registering the Workspace is retried for a few seconds, because installing or
updating a plugin recomposes the Host profile and its workspace services can be
briefly unavailable. A failure that survives the retries is reported in the
plugin's own dialog and leaves it open, so it can be retried without leaving DSH.

## Edit a saved connection

Each saved remote workspace also exposes **Edit connection**. Enter the new
host/IP, port, username, remote directory and transient credentials (password,
key path or key passphrase). Before the durable record changes, the Host
probes the new target, installs the plugin public key, verifies that the key
authenticates, and confirms the directory exists. Only after all four checks
succeed are the connection fields and host-key fingerprint rewritten and the
automatic title refreshed; the workspace id, placeholder path and Sessions are
unchanged. Running Agents in that workspace are interrupted once, the old
reconnect window is forgotten and the old pooled client, mirror bootstrap and
mention caches are dropped. A changed host key is pinned from the newly
validated target instead of failing against the old pin.

The dialog never writes passwords or passphrases to disk. If the edited target
is another saved workspace's exact host/port/user/directory, the update is
rejected before any SSH handshake.

## Delete from DSH vs. remove the saved connection

DSH's own sidebar **Delete workspace** removes only the Workspace registration
(`workspace.json`); it keeps every Session log and shows those Sessions under
the ungrouped bucket (未分组). It does not call plugins. The Host therefore
listens to `domain/changed` for the `workspace` domain: it tracks the version 3
`environments` and `workspaces` tables (an environment is written before the
Workspace record and deleted after it), and when the entity for a remote
placeholder disappears (from any folder of its environment, not only the main
one), the saved connection is marked `detached`, its reconnect window, pooled
connection and mirror cache are dropped and running Agents are interrupted
once. Startup skips detached records, so a Workspace the
operator removed is not silently re-created at the next launch. The saved list
shows it as **Detached / 未关联**.

`POST /api/remote-dialog/activate` (called by **Use**) re-registers the
placeholder, clears `detached`, and reattaches the local Sessions stored under
that placeholder's project key. Attaching is local-only and validates each
stored header through DSH's `attachSession`; sessions already claimed by another
Workspace are skipped. The same reattach runs whenever an entity is ensured
(startup recovery, Edit, Add, Refresh). Editing or refreshing a detached
connection also clears the flag.

The plugin dialog's **Remove** action deletes the saved connection as well as
the DSH Workspace registration, while still keeping Session logs (so DSH shows
them under ungrouped as well). Its confirmation now states this explicitly.

## Duplicate session protection

DSH identifies a session globally by its header id and rejects a JSONL store in
which the same session id exists under two local project directories. Re-adding
a remote directory at a new endpoint used to import the same remote `.dsh`
session into the new placeholder's project directory, making DSH's session
listing throw during `WorkspaceRegistry` startup. `workspaceController` then
stayed unavailable and every local or remote workspace creation failed with
`gateway/service-unavailable`.

The importer now builds one index of every local session id across all project
directories before writing anything. A session id that already exists anywhere
is never written again or attached to a second workspace; the existing copy is
kept. Startup runs the same scan and, when duplicates exist, quarantines the
extra copies to `$DSH_HOME/remote-dialog/quarantine/<timestamp>/sessions/`,
preferring the copy belonging to the most recently updated workspace (or to an
existing workspace claim). Duplicate session claims in
`$DSH_HOME/storages/workspace.json` are removed from the losing workspace after
backing the file up into the same quarantine directory. Nothing is deleted;
restart DSH once if its workspace service had already failed during that boot.

`GET /api/remote-dialog/health` reports duplicate session directories and
duplicate claims. `POST /api/remote-dialog/repair` performs the quarantine and
claim repair on demand and is idempotent.

## Work in the remote Session

The agent is told to use `remote_workspace` with these actions:

| Action | Purpose |
| --- | --- |
| `status` | Show the remote host and working directory. |
| `exec` | Run a shell command in the remote working directory. |
| `read` | Read a remote file with line windows. |
| `write` | Create or overwrite a remote file. |
| `edit` | Replace exact text in a remote file. |
| `list` | List a remote directory. |
| `glob` | Find remote paths by glob pattern. |
| `grep` | Search remote file contents. |
| `mkdir` / `remove` / `move` / `stat` | Remote filesystem operations. |
| `sync` | Mirror the current conversation to the remote `.dsh` folder. |

The local `read`, `write`, `edit`, `apply_patch`, `glob`, `grep`, `bash`, and
`pwsh` tools are denied in remote Sessions. Their denial names
`remote_workspace` so the model can recover.

## Mention remote files

In a remote Session, type `@` and choose an entry from the remote group. The
menu follows the shipped local semantics: a query with a slash lists that
directory (rows show the entry name and its parent directory; a drilled listing
shows a breadcrumb) while a slashless query searches the workspace. Folder rows
drill into the next level with Tab or the row chevron, and a settled pick
inserts an atomic reference whose sent form is an absolute `@path`. The standard
local `@` file source remains available for local Sessions.

## Conversation mirror

After each `turn/end`, the local session artifact is copied to

```text
<remote-directory>/.dsh/sessions/<session-id>.jsonl.zstd
```

At DSH startup and when a remote workspace is added, the plugin reads this folder
and imports logs that do not exist locally. Imported logs get the local
placeholder path in their header `cwd`, are written into the local JSONL session
store, and are attached to the Workspace, so their rows appear under the remote
workspace. An entry whose session id already exists under another local project
key is skipped without a download (plugin-written names encode the id) so it
can never create the duplicate that breaks DSH's listing. `session/flush` only
queues the mirror snapshot: DSH awaits every flush listener at its durability
checkpoints, so returning the SSH promise could block a turn for the full
20-second connect timeout on a dead host. Background syncs run only while the
connection is healthy.

## Data and credentials

| Item | Location |
| --- | --- |
| Workspace records | `$DSH_HOME/remote-dialog/workspaces.json` |
| Generated private key | `$DSH_HOME/remote-dialog/keys/id_ed25519` |
| Known hosts | `$DSH_HOME/remote-dialog/known_hosts` |
| Local placeholders | `$DSH_HOME/remote-dialog/workspaces/<id>/` |
| Session mirror (remote) | `<remote-directory>/.dsh/` |

Passwords and key passphrases are not persisted. Removing a workspace from the
plugin registry does not delete remote files, remote `.dsh` data, local
conversation logs, or the local placeholder.

## Connection loss recovery

Every pooled ssh2 client keeps a permanent `error` listener from construction.
Without it, a host that dies during a handshake emits a fatal `protocol` error
("Connection lost before handshake") from the socket-close handler, which used to
surface as an uncaught exception and terminate the DSH host process.

When the transport closes or errors unexpectedly, the pool reports the loss once
and the `ConnectionSupervisor`:

1. marks the workspace `reconnecting` and immediately cancels every running
   Agent (root Session and subagents) whose Session `cwd` maps to that remote
   workspace, keeping queued inbox work;
2. retries `ensure()` with short connect timeouts for up to 10 seconds, with
   growing delays;
3. on success marks the workspace `connected` (`restoredAt` recorded); on
   failure marks it `disconnected` with the last error.

Terminal errors (`ssh-auth-failed`, `host-key-mismatch`, unreadable key, broken
ssh2 binding) end the window after one attempt instead of repeating rejected
handshakes for ten seconds. Editing or removing a workspace bumps its
supervisor generation, so a reconnect window for the old target stops; a
connection restored by any other call also stops the loop without being torn
down. A handshake that completes after an intentional `disconnect()` is closed
immediately rather than published as an orphan. Probe/list/stat connections are
marked ephemeral and never enter the supervisor.

In-flight `exec` and SFTP operations reject as soon as the client closes, so the
interrupted turn does not wait for a dead socket. The conversation composer
(`conversation.composer.dock`) polls
`GET /api/remote-dialog/connection?sessionId=…`: while reconnecting it shows a
progress notice plus the last connection error, and after the 10 second window it shows
"Remote connection lost. Please reconnect." with a **Reconnect** button that
calls `POST /api/remote-dialog/reconnect` for another 10 second attempt. A
successful reconnect (automatic, manual or triggered by a later tool call) clears
the notice and briefly shows "Remote connection restored". Polling stops for
local Sessions, runs every 10 seconds while healthy and every second while
reconnecting, and pauses while the page is hidden. A disconnected workspace
answers `@` mention queries immediately instead of waiting behind SSH.

## Limitations

- Remote POSIX hosts only in v1; native Windows targets are not supported.
- The local file tree, terminal and diff panels do not follow the remote host.
- Conversation mirroring is a per-turn snapshot; the local log is authoritative.
- Existing local sessions are never overwritten by an import.
- A session id is stored in only one local project directory; if a remote log
  already exists under another workspace's placeholder, it is not re-imported
  into the new one. Use **Edit connection** to keep the same placeholder when
  the endpoint changes.
- Attachments are not uploaded automatically.

## Troubleshooting

A plugin reload replaces the Host module while DSH keeps running. If the fresh
module received a wrapped `ssh2` namespace, `new Client()` would throw
`TypeError: Client is not a constructor` and every remote action would look like
an SSH failure. The Host resolves `Client` across the CJS namespace and nested
ESM default wrappers, falls back to `createRequire('ssh2')`, and checks
`new Client()` during activation: an unusable module fails plugin activation
with `ssh-module-invalid` (restart DSH to reload). At runtime, programming
failures surface as `plugin-internal-error` with the original error name and
stack logged, while network, authentication, host-key and SFTP conditions keep
their own codes. `remote_workspace action=status` includes `ssh: { ok: true }`
when the client runtime is healthy; disposing the plugin closes pooled SSH
connections and marks the old pool stale, so a request still running on the
previous generation fails with `plugin-reloaded` instead of reconnecting. If the
remote host dies mid-turn, the Session is interrupted and the conversation notice
offers **Reconnect** after the 10 second automatic window; restarting the remote
SSH server does not require restarting DSH.

## Verify

1. Install and reload the Web UI.
2. Add a remote workspace from `Add workspace`.
3. Start a Session under it and ask the agent to run `pwd`, list files, and run a
   build or test command.
4. Type `@` and confirm remote files appear.
5. While a long remote command runs, stop the remote SSH server (or cut the
   network): the Session should stop immediately, DSH should stay alive, the
   conversation should show the reconnect notice for ~10 seconds and then the
   **Reconnect** button. Restore SSH and press **Reconnect** to confirm recovery.
6. Finish a turn, inspect `<remote>/.dsh/sessions/`, then restart DSH and confirm
   the conversation appears under the remote workspace.
