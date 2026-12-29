# Changelog

## 1.3.0

- Re-adapt the plugin to DeepSeek Harness `0.4.0-rc.1` (the previous
  `engines.dsh` range `^0.3.0-rc.1` rejected 0.4 and left the bundle
  incompatible/not running in the Plugin Manager). `engines.dsh` is now
  `^0.4.0-rc.1`; DSH 0.3 users should stay on 1.2.1.
- Adapt to the DSH 0.4 version 3 workspace domain. A Workspace now owns an
  environment (`defaultEnvironmentId` -> `environments` table) whose
  `resources` list its folders, instead of a single `path`. DSH-side deletion
  tracking now consumes `domain/changed` for both the `environments` and
  `workspaces` tables, handles the 0.4 write order (environment before workspace
  record; workspace record deleted before environment), matches every folder of
  a multi-folder environment (not only the main folder), and still understands
  legacy version 2 `path` payloads.
- Workspace registration, reuse and removal now find a Workspace by any folder
  of its default environment, so a multi-folder Workspace whose placeholder is a
  secondary folder is reused or deleted instead of being duplicated. Duplicate
  session claim repair resolves each Workspace's folder from the v3 environment
  when choosing the winning claim.
- Session-to-remote-workspace resolution now prefers DSH's workspace membership
  (`entity.sessionIds`) and falls back to the Session header `cwd`, so Sessions
  keep resolving after a Workspace's folders change. Shared by routes, the
  `remote_workspace` tool, the system prompt section, conversation mirroring and
  connection-loss session interruption.
- Resolve the local sessions root through the Host `dshHomePath('sessions')`
  service (with the previous `DSH_HOME`/`~/.dsh` fallback), so a configured DSH
  home is honoured for session import and duplicate repair.
- Client compatibility: inject the new `@deepseek-ai/dsh-client-input-trigger`
  package (0.4 moved the `inputTriggers` service there; the UI menu package no
  longer provides it). The new `workspace.dialogs.directoryFlow` hole used by the
  Edit workspace dialog's **Add folder** is intentionally left to DSH's shipped
  local picker, because that owner appends a local folder to an existing
  environment rather than creating a Workspace. The three Add-workspace picker
  holes keep shadowing the shipped picker at priority -100.
- Local tool guard: deny the 0.4 default `read_image` tool plus
  `str_replace_editor`, `terminal_*` and local document tools in remote Sessions
  (the previous list only covered read/write/edit/apply_patch/glob/grep/bash/pwsh),
  and give the denial a complete `ToolErrorInfo` (`name` + `code`).
- Remote session import skips logs that are not in the supported local v4 format
  (for example legacy v3 logs or v4 headers missing `isSeeded`) instead of
  writing them under a `session.v4` filename where DSH would reject them; new
  mirror frames use checksummed Zstandard frames like the shipped JSONL backend.
- Tests: workspace v3 deletion/repair, multi-folder entity reuse/removal,
  membership-first session resolution, the 0.4 tool guard, `dshHomePath` session
  root, unsupported-format import skipping, and the 0.4 client/input-trigger
  wiring (174 tests total).

## 1.2.1

- Fix the state left behind by DSH's own sidebar **Delete workspace** action.
  That action removes the DSH Workspace registration without calling this
  plugin, so its saved connection stayed active and the next startup silently
  re-created the workspace, while the existing Sessions were shown under DSH's
  "未分组" (Ungrouped) bucket. The Host now observes `domain/changed` for the
  workspace table: when a remote workspace is deleted from DSH, its saved
  connection is marked `detached`, its reconnect window/pool/mirror cache are
  dropped and running Agents are interrupted. Startup no longer re-creates
  detached workspaces, and the saved list marks them **未关联 / Detached**.
- Restore Session grouping after deletion: `POST /api/remote-dialog/activate`
  (used by **Use** in the saved list) re-registers the placeholder and
  reattaches the local Sessions belonging to that placeholder. The attach step
  is local-only (no SSH wait), validates the stored header through DSH's own
  `attachSession`, skips sessions claimed by another workspace, and also runs
  whenever a workspace entity is ensured (startup recovery, edit, add, refresh).
  Editing a detached connection or refreshing it clears `detached` as well.
- The **Remove** confirmation now explains that DSH keeps the Sessions and
  shows them under "未分组", and that **Use** in the saved list can restore their
  grouping later.
- If a workspace was deleted with 1.2.0 (before the `detached` marker existed),
  updating to 1.2.1 restores the registration and reattaches its local Sessions
  on the next plugin activation; use **Remove** in the Add-workspace dialog to
  delete the saved connection instead.
- Tests: add workspace-deletion tracker and activation/reattach coverage (146
  tests total).

## 1.2.0

- Fix the persistent `gateway/service-unavailable: active Service
  "workspaceController" is unavailable` error after a remote workspace's IP,
  username or credentials change. Re-adding the same remote directory at a new
  placeholder path used to import the same session id into a second local
  project directory; DSH's JSONL listing rejects a session id that appears in
  two project directories, which leaves its WorkspaceRegistry failed and makes
  every local or remote workspace create fail. Imports now keep one global
  session-id index across all project keys and never write or claim a second
  copy. Startup also scans for and quarantines duplicates left by earlier
  versions, and `GET /api/remote-dialog/health` / `POST
  /api/remote-dialog/repair` expose the same check and repair on demand. Extra
  copies and the original `workspace.json` are preserved under
  `$DSH_HOME/remote-dialog/quarantine/`; restart DSH once if its workspace
  service had already failed.
- Add **Edit connection** to every saved remote workspace: change host, port,
  username, remote directory or authentication without losing the workspace id,
  local placeholder, Sessions or conversation history. The new target is
  validated (probe, key install, key verification and directory stat) before
  the durable record is rewritten; a changed host key is re-pinned, the old
  reconnect window and pool entry are forgotten and running Agents are
  interrupted once. Passwords are still transient and never persisted.
- Harden the add-workspace gateway retry: wait for the Client `workspaces`
  service to come back instead of silently skipping the retry when it is
  undefined during a profile recomposition, and retry every transient
  `gateway/*` code and network failure with exponential backoff for up to 25
  seconds. Persistent gateway failures now show a localized "workspace service
  is still reloading" message in the plugin dialog rather than DSH's raw red
  gateway modal. A local directory-picker failure falls back to manual path
  input with a neutral hint and a Back button instead of a red error.
- Connection lifecycle hardening: reconfigured or removed workspaces get a new
  supervisor generation so old reconnect windows stop; terminal errors
  (`ssh-auth-failed`, `host-key-mismatch`, ...) no longer retry for 10 seconds;
  a connection restored by another call is never torn down by the loop; a
  handshake that finishes after `disconnect()` is closed instead of being
  published as an orphan connection; probe/list connections never enter the
  supervisor; `remove` interrupts running Agents before the local-tool guard
  loses the workspace mapping; and the connection banner now shows the last
  connection error.
- `session/flush` no longer returns the SSH mirror promise: DSH awaits every
  flush listener at its durability checkpoints, so a dead remote host could
  stall turns for the 20-second connect timeout. Mirroring is now queued as a
  background best-effort snapshot and skipped while the connection is not
  healthy. Disconnected workspaces also answer `@` mention queries immediately
  instead of holding them behind SSH. The connection notice stops polling for
  local Sessions, polls every 10 seconds while healthy (1 second while
  reconnecting), and pauses while the page is hidden.
- Performance: add-workspace setup now inspects the host and installs the plugin
  key over one SSH connection, reuses the directory-check connection for the
  session import, and lists directories through one pooled connection instead of
  probe + list. SFTP subsystem opens are deduplicated, directories are cached
  with a stat-first `mkdirp` fast path (a session write no longer re-walks every
  ancestor directory), `readFile` accepts the listing's known size, a mirrored
  filename's session id short-circuits already-local imports without a
  download, the no-op compression directory walk was removed, forced syncs are
  serialized, and mention queries cache raw directory listings and the workspace
  tree with shared in-flight loads.
- Tests: add duplicate-session/repair, connection edit, pool generation/cache,
  gateway retry, mention cache, supervisor retry/forget and host flush coverage
  (139 tests total).

## 1.1.9

- Fix the remaining in-place install/update activation failure: while pnpm swaps
  `node_modules`, Node can cache a partially initialized `ssh2` module whose
  `Client` export is an object rather than the constructor. `resolveSshClient`
  now detects that shape, purges the ssh2 CommonJS cache entries and reloads
  ssh2 before giving up, and the activation self-check retries for up to about
  10 seconds so a finished install ends with the plugin active.
- Resolution diagnostics now also report the `Client` export type
  (`import=object[...] client=object`) and both load attempts.

## 1.1.8

- Extend the activation ssh2 self-check retry window to about 10 seconds so an
  in-place install or update that recomposes while the package manager is still
  swapping `node_modules` can finish with the plugin active.
- Include ssh2 resolution diagnostics (imported shape and CommonJS loader error)
  in the `ssh-module-invalid` failure message and details, making a genuinely
  dangling binding diagnosable without guessing.

## 1.1.7

- Retry the activation ssh2 self-check briefly (about 1 second): an in-place
  install or update can recompose while the package manager is still swapping
  `node_modules`, and one transient probe failure previously left the plugin
  inactive until the bundle was toggled again.
- Cover the retry behaviour in the ssh runtime tests.

## 1.1.6

- Make the two composer-dock registrations (the remote badge and the connection
  notice) independent: a slot conflict on one no longer drops the other or the
  `@` mention source.
- Add client wiring tests (slot/locale/mention registration and teardown) and
  document that an in-place plugin update may need a window reload or DSH
  restart for the updated browser half to load.

## 1.1.5

- Fix a host-process crash when the remote SSH connection drops during a
  connection attempt or handshake: ssh2 emits a fatal `protocol` error
  ("Connection lost before handshake") on socket close, and a second error used to
  become an uncaught exception. Every client now keeps a permanent `error`
  listener; SFTP/channel streams are guarded too.
- Add an SSH connection lifecycle: when a pooled connection closes or errors
  unexpectedly, the active Session (including subagents) attached to that remote
  workspace is interrupted immediately (`agent.cancel`, queued inbox kept), and
  in-flight `exec`/SFTP calls reject instead of hanging.
- Retry the connection automatically for up to 10 seconds, then report the
  workspace `disconnected`; a conversation notice (composer dock) shows progress,
  then "Remote connection lost. Please reconnect." with a **Reconnect** button
  backed by `GET /api/remote-dialog/connection` and
  `POST /api/remote-dialog/reconnect`. A successful reconnect clears the notice
  and briefly shows "Remote connection restored".
- Add unit tests for the supervisor, transport-loss crash paths, exec loss and the
  new routes; document recovery in README, README.zh-CN and DETAIL.

## 1.1.4

- Resolve the ssh2 `Client` constructor across ESM/CJS wrapper shapes (nested
  default namespaces) with a `createRequire('ssh2')` fallback, fixing
  `TypeError: Client is not a constructor` after a plugin hot reload in the DSH
  host process.
- Check `new Client()` during activation and fail the plugin with
  `ssh-module-invalid` ("Restart DSH…") instead of letting every remote action
  fail later as a generic SSH error.
- Report local programming failures as `plugin-internal-error` with the original
  error name, code and logged stack, while network, authentication, host-key and
  SFTP errors keep their existing codes.
- Make pool disposal idempotent and mark a reloaded pool stale: in-flight calls
  from the old plugin instance fail with `plugin-reloaded`, pooled connections
  are closed and counted in the log, and `remote_workspace action=status`
  reports the SSH runtime health.

## 1.1.3

- Refresh the documentation screenshots: the current remote `@` menu capture
  replaces the older workspace-picker image in the README and detail page.

## 1.1.2

- Make the remote `@` menu behave like the shipped local one: a query with a
  slash lists that remote directory (so Tab / chevron drill-down keeps listing
  the next level instead of closing), a slashless query searches the workspace,
  and candidate paths are relative to the remote workspace root.
- Rows now show the entry name with its parent directory as the description, are
  grouped under the Files heading, and drilled listings carry a breadcrumb header
  with a clickable root.
- Keep the shared mention grammar: drilled folders insert relative `@dir/` text
  (quoted when the path has spaces), while a settled pick inserts an atomic
  reference sent as an absolute remote `@path`.
- Rank candidates with the shipped local tiers and cap results at the shipped
  default; drop hidden entries and the same excluded directories as local search.

## 1.1.1

- Fix the remote directory browser ignoring every pick: the Host listing
  projection dropped each entry's absolute `path`, so clicking a directory row
  re-listed the home directory instead of the picked child and the dialog looked
  unselectable.
- Keep the browser resilient when an entry arrives without `path` by resolving
  the child path from the directory currently on screen.
- Add regression tests for the listing projection.

## 1.1.0

- Fix a workspace-registration failure after installing the plugin: adopting a
  remote or local directory used to surface
  `workspace create failed: gateway/service-unavailable: ... "workspaceController" is unavailable`
  in DSH's folder-error dialog when the Host profile was still recomposing.
- The pick flow now registers the workspace through the Client workspace service
  with bounded retries before handing the path to DSH, and reports a persistent
  failure inside the plugin's own dialog instead of reloading the page over the
  error modal.
- The Host startup restore no longer waits inside `apply`: it runs after the
  plugin's activation settles, so neither boot nor a live plugin installation
  blocks on SSH round trips or mirrored session imports.
- Workspace registration recreates a missing local placeholder directory and
  retries a transient registry failure, so a remote workspace is not silently
  lost when the placeholder or the Host services are briefly unavailable.
- Client slot registrations (directory flows, composer badge, `@` source) are
  independent and tolerate a conflicting registration from another copy of the
  plugin.

## 1.0.0

- Initial release.
- Package, repository, remote data directory and API namespace are named `dsh-remote-dialog`.
- Add remote SSH directories as Workspaces from the Workspace picker.
- Add the `remote_workspace` agent tool for remote shell and file operations.
- Add remote `@` file and directory references in the composer.
- Mirror conversation logs to `<remote>/.dsh/sessions/` and restore them at startup.
- Add a tool guard and system prompt section that keep local file/shell tools out of remote Sessions.
- Add bilingual UI dictionaries, English and Chinese documentation, CI, and zip packaging.
