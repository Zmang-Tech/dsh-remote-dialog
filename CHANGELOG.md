# Changelog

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
