# Changelog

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
