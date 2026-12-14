# Changelog

## 1.0.0

- Initial release.
- Package, repository, remote data directory and API namespace are named `dsh-remote-dialog`.
- Add remote SSH directories as Workspaces from the Workspace picker.
- Add the `remote_workspace` agent tool for remote shell and file operations.
- Add remote `@` file and directory references in the composer.
- Mirror conversation logs to `<remote>/.dsh/sessions/` and restore them at startup.
- Add a tool guard and system prompt section that keep local file/shell tools out of remote Sessions.
- Add bilingual UI dictionaries, English and Chinese documentation, CI, and zip packaging.
