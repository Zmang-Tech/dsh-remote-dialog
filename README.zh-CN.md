# dsh-remote-dialog

为 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 提供远程 SSH 工作区。

把远程 Linux 或 macOS 机器上的目录添加为工作区后，Agent 会在该远程机器上读写文件、
执行 Shell 命令、运行测试、编译和包管理，而对话仍显示在 DSH Web UI 中。在输入框中输入
`@` 可以引用远程文件和目录。会话记录会镜像到 `<远程工作区>/.dsh/sessions`，下次打开
该工作区时自动恢复。

作者：[Zmang-Tech](https://github.com/Zmang-Tech) · 许可证：Apache-2.0

## 界面截图

### 添加远程工作区

![添加远程工作区对话框](images/add-remote-dialog.png)

点击 **添加工作区** 后，可以选择 **远程工作区** 或 **本地工作区**。远程表单通过 SSH
连接并记录主机密钥指纹，支持浏览远程目录；已保存的远程工作区会列出 **使用** 和
**移除** 操作。移除只删除工作区注册，不会删除远程文件或会话记录。

### 在输入框中引用远程文件

![远程工作区 `@` 菜单](images/remote-mentions.png)

在远程会话的输入框中输入 `@` 即可打开远程分组：行按“文件”分组列出远程工作区的文件和
目录，交互与本地引用一致——目录可用 Tab 或行末箭头下钻，并显示回到工作区根的面包屑；
选中后以绝对 `@path` 引用发送。远程工作区同样会与本地项目一起显示在工作区选择器中。

### 插件详情页

![远程工作区插件详情页](images/plugin-detail.png)

插件会出现在 **插件** 页面中，显示标题、版本、描述、图标和启用开关；详情页由包内的
Markdown 文档生成。

## 功能

- **添加远程工作区**：在工作区选择器中点击 **远程工作区**，填写 SSH 主机、端口、用户和
  认证方式，浏览远程目录并添加为工作区。
- **远程命令与文件工具**：Agent 获得 `remote_workspace` 工具，支持 `exec`、`read`、
  `write`、`edit`、`list`、`glob`、`grep`、`mkdir`、`remove`、`move`、`stat`、`sync`、
  `status` 等操作。相对路径基于远程工作区根目录解析。
- **正确的工具路由**：远程会话中，本地的 `read`、`write`、`edit`、`apply_patch`、
  `glob`、`grep`、`bash`、`pwsh` 工具会被明确拒绝并提示改用 `remote_workspace`，
  避免 Agent 误操作本地占位目录。
- **远程 `@` 引用**：输入框的 `@` 菜单会列出当前远程工作区的文件和目录，交互与本地一致：
  行名显示条目名、说明显示其父目录；目录行可用 Tab 或行末箭头继续下钻（带面包屑导航），
  选中后以绝对 `@path` 文本发送给远程机器。
- **远程会话记录**：每轮对话结束后，本地会话日志会镜像到
  `<远程>/.dsh/sessions/`。插件启动和添加工作区时，会把 `.dsh` 中缺少的会话导入本地
  会话存储，从而在远程工作区下重新看到历史对话。
- **断线保护与重连**：远程 SSH 连接在执行中意外断开时，插件会立刻中断当前会话
  （含子代理），并在对话界面自动重试最多 10 秒；仍失败时显示“远程连接已断开，请重新链接”
  横幅和 **重新链接** 按钮，由用户手动重连。SSH 传输层错误不再导致 DSH 主进程崩溃。
- **不保存密码**：添加时使用一次密码（或已有私钥）安装插件生成的 Ed25519 公钥，之后
  使用私钥连接。密码不会写入磁盘。
- **注册重试**：安装或更新插件时 Host 会重算配置，工作区服务可能短暂不可用。选择目录
  时插件会重试注册工作区几秒钟，持续失败会在插件自己的对话框中提示，因此安装插件后
  不会再弹出 DSH 的“无法打开文件夹”报错。
- **中英文界面与文档**。

## 环境要求

- DSH `0.3.0-rc.1` 或兼容的 `0.3.x` 版本。
- Host 运行时需要 Node.js 24 或更高版本（DSH Desktop 运行时已内置）。
- 运行 DSH 的机器上有 OpenSSH 的 `ssh-keygen`（插件使用 `ssh-keygen` 生成密钥；
  SSH 连接本身通过 `ssh2` 完成，不依赖本地 `ssh` 命令）。
- 远程 Linux/macOS 主机开启 SSH 服务并支持 SFTP。v1 不支持原生 Windows 远程主机
  （远程探测和 `.dsh` 路径基于 POSIX Shell）。
- 远程用户对所选目录和 `~/.ssh/authorized_keys` 有写权限。

## 安装

### 从 npm 安装

```bash
dsh plugin install dsh-remote-dialog
```

或在 **插件 → 添加插件** 中输入 `dsh-remote-dialog`。

### 从本地目录安装

```bash
npm install
```

然后在 **插件 → 添加插件 → 本地目录** 中选择本包目录，并确认 **远程工作区** 这一行已启用。
安装后刷新一次 Web UI，以加载新的客户端模块。

## 使用

1. 在左侧工作区栏点击 **添加工作区**。
2. 选择 **远程工作区**。
3. 填写主机、端口、用户名，以及密码或私钥路径，点击 **连接**。首次连接会记录主机密钥指纹。
4. 浏览到远程项目目录，点击 **使用此目录**。
5. 页面会刷新，左侧出现远程工作区。在其中新建会话，即可让 Agent 读取代码、运行测试或编译。
6. 在输入框输入 `@` 引用远程文件；目录可用 Tab 或行末箭头继续下钻。

插件会在远程目录写入：

```text
.dsh/
  README.md
  remote-dialog.json
  sessions/
    <session-id>.jsonl.zstd
```

## 工作原理

- Host 插件把远程工作区记录保存在 `$DSH_HOME/remote-dialog/`。每个远程工作区有一个
  本地占位目录 `$DSH_HOME/remote-dialog/workspaces/<id>/`，DSH 的工作区注册表指向
  这个占位目录；它不用于存放项目文件。
- SSH/SFTP 由 [`ssh2`](https://github.com/mscdex/ssh2) 提供，每个远程工作区复用一条连接。
- `remote_workspace` 工具全局注册，根据当前会话的 `cwd` 找到对应远程工作区。系统提示词
  只对远程会话注入远程主机和目录信息。
- 工具守卫会拒绝远程会话中的本地文件/Shell 工具。
- `turn/end` 后，插件防抖地把本地会话日志复制到远程 `.dsh/sessions/`。启动时列出该目录，
  把本地缺少的会话导入本地会话存储（重写 header 中的 `cwd` 为本地占位路径），并挂到
  对应工作区下。

## 已知限制

- 右侧文件树、终端面板和 diff 视图仍显示本地路径。请通过 `remote_workspace` 工具或
  `@` 菜单操作远程文件。
- v1 仅支持 POSIX Shell + SFTP 的远程主机，不支持原生 Windows 远程主机。
- 会话镜像是在每轮结束后写入的快照，不是实时逐字节复制。轮次中途崩溃可能丢失该轮在
  远程的副本，本地日志仍是权威来源。
- 导入按会话 id 合并；已存在的本地会话不会被覆盖。如需强制重新导入，请删除对应的本地
  会话文件。
- DSH 启动时最好能连上远程主机；连不上会在 Host 日志中记录。主机恢复后，可在工作区
  选择器中对已保存工作区点击 **使用** 触发恢复。
- 插件没有单独的主机密钥管理页面；首次观察到的密钥会固定在插件数据目录中。服务器重装后
  请移除并重新添加工作区。
- 附件和图片不会自动上传到远程主机；请使用 `remote_workspace action=write` 或
  `action=exec` 传输文件。

## 故障排查

- **更新插件后所有远程操作立刻失败**并提示 `plugin-internal-error` 或
  `ssh-module-invalid`：说明 DSH 宿主进程在热更新后持有失效的 `ssh2` 模块绑定。
  插件会兼容多种 ESM/CJS 包装并回退到 CommonJS 加载，发现原地安装期间缓存的 `ssh2`
  模块只初始化了一半时会清理缓存并重新加载，启动自检最长重试约 10 秒；若自检仍无法
  初始化，会在激活时直接报错而不是把每个操作都变成 `SSH operation failed`，此时重启
  DSH 即可干净重载。
- `remote_workspace action=status` 会返回 `ssh: { "ok": true }` 表示 SSH 客户端模块正常；
  本地编程错误以 `plugin-internal-error` 返回（带原始错误名与重启提示），网络/认证/主机
  密钥/SFTP 问题仍保持各自错误码（`ssh-auth-failed`、`ssh-unreachable`、`ssh-timeout`、
  `sftp-failed` 等）。
- 插件重载时会关闭连接池并把旧实例标记为失效；仍在旧实例上执行的请求会返回
  `plugin-reloaded`，重试即可。
- **会话执行期间远程主机宕机**：宿主进程不会再因 ssh2 传输层错误崩溃。当前会话（含
  子代理）会立即中断，插件自动重连最多 10 秒；对话界面先显示“正在重新连接…”，失败后
  显示“远程连接已断开，请重新链接”和 **重新链接** 按钮。重连成功后重新发送被中断的
  消息即可。
- **原地更新插件后**：Host 侧修复会在插件重载后立即生效，但 DSH 当前窗口仍持有旧的
  浏览器启动图（boot graph）。如果更新后没有出现断线提示等界面变化，请刷新一次窗口或
  重启 DSH，让新的浏览器端代码加载。

## 配置

当前没有用户可编辑的 Host 配置。运行时默认值：

| 项目 | 默认值 |
| --- | --- |
| 数据目录 | `$DSH_HOME/remote-dialog` |
| 会话根目录 | `$DSH_HOME/sessions` |
| 连接超时 | 20 秒 |
| 命令超时 | 120 秒 |
| 单次读取上限 | 1 MiB |

`$DSH_HOME` 默认为 `~/.dsh`。

## 开发

```bash
npm install
npm test          # node:test 单元测试
npm run check     # 语法、清单、语言文件、打包检查
npm run build:zip # 生成 dist/dsh-remote-dialog-v1.1.9.zip
```

本包是 DSH bundle：`cordis.patch.yml` 插入 Host 行，`package.json` 的 `dsh.client`
让 Web UI 加载 `client.js`。

## 许可证

Apache-2.0，详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
