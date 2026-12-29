/**
 * dsh-remote-dialog - browser half.
 *
 * Adds a "Remote workspace" flow to every directory-picking surface, lists
 * remote files and directories in the composer @ menu, and shows a small badge
 * in remote Sessions. All Host work goes through /api/remote-dialog.
 */
window.__ModuleLoader__.load({
  id: 'dsh-remote-dialog',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React

    const NS = 'remoteDialog'
    const API = '/api/remote-dialog'

    const zh = {
      title: '添加远程工作区',
      subtitle: '通过 SSH 将远程目录添加为工作区。DeepSeek Harness 将在远程机器上读取文件、运行命令并执行编译测试。',
      local: '本地工作区',
      localHint: '选择本机目录（原有行为）',
      remote: '远程工作区',
      remoteHint: 'SSH 主机上的目录',
      saved: '已保存的远程工作区',
      noSaved: '还没有远程工作区',
      host: '主机',
      port: '端口',
      username: '用户名',
      auth: '认证方式',
      password: '密码',
      privateKey: '私钥',
      keyPath: '私钥路径',
      passphrase: '私钥口令（可选）',
      connect: '连接',
      connecting: '连接中…',
      disconnect: '断开',
      remotePath: '远程目录',
      browse: '浏览',
      parent: '上一级',
      useFolder: '使用此目录',
      cancel: '取消',
      back: '返回',
      remove: '移除',
      use: '使用',
      saving: '正在添加远程工作区…',
      registering: '正在注册到 DSH 工作区…',
      registerFailed: '无法在 DSH 中注册该工作区：',
      loading: '加载中…',
      emptyDirectory: '目录为空',
      chooseMode: '选择工作区类型',
      hostRequired: '请填写主机地址。',
      usernameRequired: '请填写用户名。',
      passwordRequired: '请填写密码或私钥路径。',
      pathRequired: '请选择远程目录。',
      added: '远程工作区已添加，正在刷新页面…',
      error: '操作失败',
      close: '关闭',
      dirsFirst: '文件夹',
      files: '文件',
      crumbRoot: '工作区',
      sessionRemote: '远程工作区',
      chooseLocalPath: '本机目录路径',
      localPathHint: '输入本机绝对路径，或点击“浏览”使用系统目录选择器。',
      pick: '浏览…',
      refresh: '刷新',
      retry: '重试',
      addAnother: '再添加一个',
      removeConfirm: '从工作区列表移除这个远程工作区？远程文件不会被删除；该工作区的会话会保留并显示在 DSH 的“未分组”中。之后可在已保存列表中点击“使用”恢复分组。',
      detached: '未关联',
      connectionLost: '远程连接已断开',
      reconnecting: '远程连接已断开，正在重新连接…',
      reconnectAutoHint: '（最多尝试 10 秒）',
      reconnectRequired: '远程连接已断开，请重新链接',
      reconnectInterrupted: '当前执行已中断，重新链接后请重新发送消息。',
      reconnect: '重新链接',
      reconnectInProgress: '正在重新链接…',
      reconnectFailed: '手动重新链接失败：',
      reconnected: '远程连接已重新链接',
      edit: '编辑连接',
      editTitle: '编辑远程工作区连接',
      editSubtitle: '修改主机、端口、用户名或远程目录，并用新凭据重新安装插件公钥。',
      editCredentialsHint: '保存前会先用这里的凭据连接新目标并重新安装插件公钥；密码不会保存。',
      editRemotePath: '远程目录',
      saveConnection: '保存并重新连接',
      savingConnection: '正在更新连接…',
      updated: '连接已更新，正在刷新页面…',
      pickerFallback: '系统目录选择器暂时不可用，请直接输入本机目录路径。',
      registerUnavailable: 'DSH 的工作区服务正在重新加载，请稍等几秒后再点一次。',
      workspaceExists: '这个远程目录已经保存过了。请关闭对话框，在“已保存的远程工作区”中点击“编辑连接”更新主机、用户名或凭据。',
      connectionError: '最近一次连接错误：',
    }
    const en = {
      title: 'Add remote workspace',
      subtitle: 'Attach a directory on an SSH machine as a workspace. DeepSeek Harness reads files, runs commands, tests and builds on that machine.',
      local: 'Local workspace',
      localHint: 'Pick a directory on this computer (the existing behavior)',
      remote: 'Remote workspace',
      remoteHint: 'A directory on an SSH host',
      saved: 'Saved remote workspaces',
      noSaved: 'No remote workspace yet',
      host: 'Host',
      port: 'Port',
      username: 'Username',
      auth: 'Authentication',
      password: 'Password',
      privateKey: 'Private key',
      keyPath: 'Private key path',
      passphrase: 'Key passphrase (optional)',
      connect: 'Connect',
      connecting: 'Connecting…',
      disconnect: 'Disconnect',
      remotePath: 'Remote directory',
      browse: 'Browse',
      parent: 'Parent',
      useFolder: 'Use this directory',
      cancel: 'Cancel',
      back: 'Back',
      remove: 'Remove',
      use: 'Use',
      saving: 'Adding remote workspace…',
      registering: 'Registering the DSH workspace…',
      registerFailed: 'The DSH workspace could not be registered: ',
      loading: 'Loading…',
      emptyDirectory: 'This directory is empty',
      chooseMode: 'Choose a workspace kind',
      hostRequired: 'Enter a host address.',
      usernameRequired: 'Enter a username.',
      passwordRequired: 'Enter a password or a private key path.',
      pathRequired: 'Choose a remote directory.',
      added: 'Remote workspace added. Reloading the page…',
      error: 'Operation failed',
      close: 'Close',
      dirsFirst: 'Folders',
      files: 'Files',
      crumbRoot: 'Workspace',
      sessionRemote: 'Remote workspace',
      chooseLocalPath: 'Local directory path',
      localPathHint: 'Type an absolute local path, or press Browse to use the system picker.',
      pick: 'Browse…',
      refresh: 'Refresh',
      retry: 'Retry',
      addAnother: 'Add another',
      removeConfirm: 'Remove this remote workspace from the workspace list? Remote files are not deleted; its sessions are kept and shown under Ungrouped. Use in the saved list restores their grouping.',
      detached: 'Detached',
      connectionLost: 'Remote connection lost',
      reconnecting: 'Remote connection lost. Reconnecting…',
      reconnectAutoHint: ' (trying for up to 10 seconds)',
      reconnectRequired: 'Remote connection lost. Please reconnect.',
      reconnectInterrupted: 'The running execution was interrupted. Resend your message after reconnecting.',
      reconnect: 'Reconnect',
      reconnectInProgress: 'Reconnecting…',
      reconnectFailed: 'Manual reconnect failed: ',
      reconnected: 'Remote connection restored',
      edit: 'Edit connection',
      editTitle: 'Edit remote workspace connection',
      editSubtitle: 'Change the host, port, username, or remote directory and reinstall the plugin public key with new credentials.',
      editCredentialsHint: 'These credentials are used once to reach the new target and install the plugin key; the password is not saved.',
      editRemotePath: 'Remote directory',
      saveConnection: 'Save and reconnect',
      savingConnection: 'Updating connection…',
      updated: 'Connection updated. Reloading the page…',
      pickerFallback: 'The system directory picker is unavailable. Type the local directory path instead.',
      registerUnavailable: 'The DSH workspace service is still reloading. Wait a few seconds and try again.',
      workspaceExists: 'This remote directory is already saved. Close this dialog and use Edit connection in Saved remote workspaces to update the host, username, or credentials.',
      connectionError: 'Last connection error: ',
    }

    /** CSS values kept local so the dialog inherits the host theme. */
    const theme = {
      panel: {
        margin: 'auto',
        padding: 0,
        border: '1px solid var(--dsw-alias-border-secondary, rgba(255,255,255,.12))',
        borderRadius: 14,
        background: 'var(--dsw-alias-bg-elevated, #262626)',
        color: 'var(--dsw-alias-text-primary, #f4f4f4)',
        boxShadow: '0 24px 80px rgba(0,0,0,.45)',
        width: 'min(640px, calc(100vw - 32px))',
        maxHeight: 'min(760px, calc(100vh - 40px))',
        overflow: 'auto',
        font: '14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif',
      },
      header: { padding: '20px 22px 8px' },
      body: { padding: '8px 22px 20px' },
      footer: {
        display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8,
        padding: '14px 22px', borderTop: '1px solid var(--dsw-alias-border-secondary, rgba(255,255,255,.1))',
      },
      title: { margin: 0, fontSize: 18, fontWeight: 600 },
      subtitle: { margin: '8px 0 0', fontSize: 13, color: 'var(--dsw-alias-text-secondary, #aaa)' },
      label: { display: 'block', margin: '12px 0 6px', fontSize: 12, color: 'var(--dsw-alias-text-secondary, #aaa)' },
      input: {
        width: '100%', boxSizing: 'border-box', padding: '8px 10px', borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-secondary, rgba(255,255,255,.16))',
        background: 'var(--dsw-alias-bg-primary, #1e1e1e)', color: 'inherit', font: 'inherit', outline: 'none',
      },
      button: {
        padding: '8px 13px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-secondary, rgba(255,255,255,.14))',
        background: 'var(--dsw-alias-bg-secondary, rgba(255,255,255,.06))', color: 'inherit', font: 'inherit', cursor: 'pointer',
      },
      primary: {
        padding: '8px 13px', borderRadius: 8, border: '1px solid transparent',
        background: 'var(--dsw-alias-accent, #4d7cfe)', color: '#fff', font: 'inherit', cursor: 'pointer',
      },
      danger: {
        padding: '6px 10px', borderRadius: 7, border: '1px solid var(--dsw-alias-border-secondary, rgba(255,255,255,.14))',
        background: 'transparent', color: 'var(--dsw-alias-text-secondary, #bbb)', font: 'inherit', cursor: 'pointer',
      },
      card: {
        padding: 12, borderRadius: 10, border: '1px solid var(--dsw-alias-border-secondary, rgba(255,255,255,.12))',
        background: 'var(--dsw-alias-bg-secondary, rgba(255,255,255,.035))',
      },
      muted: { color: 'var(--dsw-alias-text-secondary, #9a9a9a)' },
      error: { margin: '10px 0 0', padding: '8px 10px', borderRadius: 8, background: 'rgba(220,60,60,.14)', color: '#ff9f9f', whiteSpace: 'pre-wrap' },
      info: { margin: '10px 0 0', padding: '8px 10px', borderRadius: 8, background: 'rgba(245,166,35,.12)', color: '#f5c26b', whiteSpace: 'pre-wrap' },
      success: { margin: '10px 0 0', padding: '8px 10px', borderRadius: 8, background: 'rgba(40,180,100,.14)', color: '#8ee2b0' },
      row: {
        display: 'flex', alignItems: 'center', gap: 10, padding: '8px 10px', borderRadius: 8, cursor: 'pointer',
        border: '1px solid transparent',
      },
      list: { marginTop: 10, maxHeight: 280, overflow: 'auto', border: '1px solid var(--dsw-alias-border-secondary, rgba(255,255,255,.1))', borderRadius: 10 },
      crumb: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 12 },
    }

    /** Call one authenticated Host route and unwrap the envelope. */
    async function api(route, options = {}) {
      const response = await fetch(`${API}/${route}`, {
        method: options.method || 'GET',
        headers: options.body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: options.signal,
        credentials: 'same-origin',
      })
      let payload
      try {
        payload = await response.json()
      } catch {
        throw new Error(`HTTP ${response.status}`)
      }
      if (payload?.ok !== true) {
        const error = new Error(payload?.error?.message || `HTTP ${response.status}`)
        error.code = payload?.error?.code
        throw error
      }
      return payload.value
    }

    /** Wait for one short delay. */
    function sleep(ms) {
      return new Promise(resolve => setTimeout(resolve, ms))
    }

    /** Gateway/service failures that can heal while the Host recomposes. */
    const TRANSIENT_GATEWAY_PATTERN = /gateway\/(?:service-unavailable|peer-disposed|context-unavailable|context-failed|lookup-unavailable|method-unavailable|invocation-unavailable|definition-unavailable)|service-unavailable|peer-disposed|no longer mounted|transport failure|HTTP 5\d\d|Failed to fetch|ECONN|network/i

    /** Whether a failed call looks like a transient Host/gateway availability gap. */
    function isTransientGatewayError(error) {
      const message = String(error?.message ?? error ?? '')
      return TRANSIENT_GATEWAY_PATTERN.test(message)
    }

    /** Build the same shape the gateway uses when the workspace service is absent. */
    function gatewayUnavailableError(cause) {
      const error = new Error('gateway/service-unavailable: the DSH workspace service is not mounted yet.')
      error.code = 'gateway/service-unavailable'
      if (cause !== undefined) error.cause = cause
      return error
    }

    /** Retry delays: 0.25s, 0.5s, 1s, 2s, then 4s. */
    function retryDelay(attempt) {
      return Math.min(4000, 250 * 2 ** Math.min(attempt, 4))
    }

    /**
     * Register the picked directory through the Client workspace service before
     * handing it to the shipped directory-flow owner.
     *
     * The owner adopts a pick with one `workspace/create` call and shows any
     * failure in its own folder-error modal. During a profile recomposition the
     * workspace controller can be briefly unmounted: `ctx.get('workspaces')`
     * then returns undefined. The old code treated that as "nothing to do" and
     * fell straight through to the owner's one-shot call, which is how a
     * transient gateway gap became a red `gateway/service-unavailable` modal.
     *
     * Wait for the service to reappear and retry transient gateway failures
     * with a bounded exponential backoff. Only a non-transient failure (for
     * example an invalid path) is thrown immediately.
     */
    async function registerWorkspacePath(ctx, target, options = {}) {
      const deadlineMs = options.deadlineMs ?? 25000
      const retry = typeof options.retryDelay === 'function' ? options.retryDelay : retryDelay
      const wait = typeof options.sleep === 'function' ? options.sleep : sleep
      const deadline = Date.now() + deadlineMs
      let attempt = 0
      let lastError
      for (;;) {
        let service
        try {
          service = ctx && typeof ctx.get === 'function' ? ctx.get('workspaces') : undefined
        } catch (caught) {
          lastError = gatewayUnavailableError(caught)
        }
        if (service !== undefined && service !== null && typeof service.create === 'function') {
          try {
            await service.create({ path: target })
            return true
          } catch (caught) {
            lastError = caught
            if (!isTransientGatewayError(caught)) throw caught
          }
        } else if (lastError === undefined) {
          lastError = gatewayUnavailableError()
        }
        const delay = retry(attempt)
        if (Date.now() + delay >= deadline) break
        attempt += 1
        await wait(delay)
      }
      if (lastError === undefined || !isTransientGatewayError(lastError)) lastError = gatewayUnavailableError(lastError)
      throw lastError
    }

    /** Format one path with the shared @ mention grammar (the local source uses the same spelling). */
    function mentionText(remotePath, directory) {
      const raw = String(remotePath || '')
      if (raw === '') return undefined
      const target = directory ? `${raw.replace(/\/+$/u, '')}/` : raw
      if (target === '' || target === '/') return '@'
      if (/[\u0000-\u001f\u007f-\u009f"]/u.test(target)) return undefined
      if (!/\s/u.test(target)) return `@${target}`
      return directory ? `@"${target}` : `@"${target}"`
    }

    /** Split one candidate path into the row name and the directory it lives in. */
    function pathParts(relativePath) {
      const path = String(relativePath || '')
      const slash = path.lastIndexOf('/')
      return { name: slash < 0 ? path : path.slice(slash + 1), parent: slash < 0 ? '' : path.slice(0, slash) }
    }

    /** Join a workspace root and one candidate's relative path. */
    function absoluteMentionPath(rootPath, relativePath) {
      const base = String(rootPath || '').replace(/\/+$/u, '')
      const relative = String(relativePath || '').replace(/^\/+/u, '')
      if (relative === '') return base === '' ? '/' : base
      return base === '' ? `/${relative}` : `${base}/${relative}`
    }

    /** Resolve one listing entry's absolute path from the browsed directory. */
    function childPath(base, name) {
      const root = String(base ?? '/')
      const prefix = root === '' || root === '/' ? '/' : `${root.replace(/\/+$/u, '')}/`
      return `${prefix}${String(name ?? '').replace(/^\/+/u, '')}`
    }

    /** Strip the API's absolute path to a readable label. */
    function labelOf(path, root) {
      if (root && path.startsWith(root)) {
        const relative = path.slice(root.length).replace(/^\/+/u, '')
        return relative === '' ? '/' : relative
      }
      return path
    }

    /** Render one remote directory entry row. */
    function EntryRow({ entry, onOpen }) {
      const directory = entry.type === 'directory'
      return h('div', {
        style: { ...theme.row, cursor: directory ? 'pointer' : 'default' },
        onClick: directory ? () => onOpen(entry) : undefined,
        onKeyDown: directory ? event => { if (event.key === 'Enter') onOpen(entry) } : undefined,
        tabIndex: directory ? 0 : undefined,
        role: directory ? 'button' : undefined,
      },
        h('span', { style: { width: 20, textAlign: 'center', ...theme.muted } }, directory ? '▸' : '·'),
        h('span', { style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, entry.name + (directory ? '/' : '')),
        h('span', { style: { ...theme.muted, fontSize: 12 } }, directory ? '' : (entry.size === 0 ? '' : `${Math.max(1, Math.round(entry.size / 1024))} KB`)),
      )
    }

    /** The directory-flow occupant used by all three Workspace pickers. */
    function RemoteWorkspaceFlow(props) {
      const { open, busy, onPicked, onCancel, onError } = props
      const t = props.t || (key => en[key] || key)
      const dialogRef = useRef(null)
      const [saved, setSaved] = useState([])
      const [view, setView] = useState('choose')
      const [form, setForm] = useState({ host: '', port: 22, username: 'root', authType: 'password', password: '', privateKeyPath: '', passphrase: '', remotePath: '' })
      const [auth, setAuth] = useState(null)
      const [pathValue, setPathValue] = useState('')
      const [entries, setEntries] = useState([])
      const [currentPath, setCurrentPath] = useState('')
      const [parentPath, setParentPath] = useState(null)
      const [loading, setLoading] = useState(false)
      const [saving, setSaving] = useState(false)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [hint, setHint] = useState('')
      const [editing, setEditing] = useState(null)
      const [localPath, setLocalPath] = useState('')

      useEffect(() => {
        if (!open) {
          setView('choose')
          setError('')
          setNotice('')
          setHint('')
          setEditing(null)
          setSaving(false)
          return
        }
        let cancelled = false
        api('state').then(value => {
          if (!cancelled) setSaved(Array.isArray(value?.workspaces) ? value.workspaces : [])
        }).catch(() => {})
        return () => { cancelled = true }
      }, [open])

      useEffect(() => {
        const dialog = dialogRef.current
        if (dialog === undefined || dialog === null) return
        if (open && !dialog.open) {
          try { dialog.showModal() } catch { /* fallback: rendered in place */ }
        }
        if (!open && dialog.open) {
          try { dialog.close() } catch { /* ignore */ }
        }
      }, [open])

      useEffect(() => {
        if (!open) return
        const onKey = event => {
          if (event.key === 'Escape' && !busy && !saving) {
            event.preventDefault()
            onCancel()
          }
        }
        window.addEventListener('keydown', onKey, true)
        return () => window.removeEventListener('keydown', onKey, true)
      }, [open, busy, saving, onCancel])

      const connect = useCallback(async () => {
        setError('')
        if (String(form.host).trim() === '') { setError(t('hostRequired')); return }
        if (String(form.username).trim() === '') { setError(t('usernameRequired')); return }
        if (form.authType === 'password' && form.password === '') { setError(t('passwordRequired')); return }
        if (form.authType === 'privateKey' && form.privateKeyPath.trim() === '') { setError(t('passwordRequired')); return }
        setLoading(true)
        try {
          const value = await api('probe', { method: 'POST', body: form })
          setAuth(value)
          setView('browse')
          const start = value.home || '/'
          setPathValue(start)
          await openPath(start, value)
        } catch (caught) {
          setError(caught.message || String(caught))
        } finally {
          setLoading(false)
        }
      }, [form, t])

      const openPath = useCallback(async (target, connection = auth) => {
        setError('')
        setLoading(true)
        try {
          const value = await api('list', { method: 'POST', body: { ...form, path: target } })
          setEntries(Array.isArray(value.entries) ? value.entries : [])
          setCurrentPath(value.path || target)
          setParentPath(value.parent ?? null)
          setPathValue(value.path || target)
        } catch (caught) {
          setError(caught.message || String(caught))
        } finally {
          setLoading(false)
        }
      }, [form, auth])

      /**
       * Register the picked directory, then hand it to the shipped owner.
       *
       * Returns false when registration failed; the dialog keeps the error and
       * stays open so the operator can retry, instead of reloading the page over
       * the owner's folder-error modal.
       */
      const commitPicked = useCallback(async target => {
        setError('')
        setHint('')
        setSaving(true)
        try {
          await registerWorkspacePath(props.ctx, target)
        } catch (caught) {
          setSaving(false)
          setError(isTransientGatewayError(caught) ? t('registerUnavailable') : `${t('registerFailed')}${caught?.message || String(caught)}`)
          return false
        }
        try {
          onPicked(target)
        } catch (caught) {
          onError?.(caught?.message || String(caught))
        }
        return true
      }, [props.ctx, onPicked, onError, t])

      const useCurrentFolder = useCallback(async () => {
        if (currentPath === '') { setError(t('pathRequired')); return }
        setSaving(true)
        setError('')
        try {
          const value = await api('add', { method: 'POST', body: { ...form, remotePath: currentPath } })
          const accepted = await commitPicked(value.localPath)
          if (!accepted) return
          setNotice(t('added'))
          // Reload so the new Workspace, its restored Sessions, and the remote
          // environment are all visible in one consistent page state.
          setTimeout(() => window.location.reload(), 700)
        } catch (caught) {
          setError(caught?.code === 'workspace-exists' ? t('workspaceExists') : caught.message || String(caught))
          setSaving(false)
        }
      }, [currentPath, form, commitPicked, t])

      const useSaved = useCallback(async workspace => {
        setError('')
        setHint('')
        setSaving(true)
        try {
          // Re-register the placeholder and reattach local Sessions that DSH
          // moved to Ungrouped after its own workspace delete. Local-only, so a
          // disconnected host does not block this click.
          await api('activate', { method: 'POST', body: { workspaceId: workspace.id } })
        } catch (caught) {
          setSaving(false)
          setError(caught.message || String(caught))
          return
        }
        await commitPicked(workspace.localPath)
      }, [commitPicked])

      const removeSaved = useCallback(async workspace => {
        if (!window.confirm(t('removeConfirm'))) return
        setError('')
        try {
          await api('remove', { method: 'POST', body: { workspaceId: workspace.id } })
          setSaved(current => current.filter(item => item.id !== workspace.id))
          // The Workspace registration is removed on the Host too; reload so
          // the sidebar reflects the new remote-dialog list.
          setTimeout(() => window.location.reload(), 500)
        } catch (caught) {
          setError(caught.message || String(caught))
        }
      }, [t])

      const chooseLocal = useCallback(async () => {
        setError('')
        setHint('')
        try {
          const service = props.ctx && props.ctx.get ? props.ctx.get('uiWorkspace') : undefined
          if (service && typeof service.pickDirectory === 'function') {
            const picked = await service.pickDirectory()
            if (typeof picked === 'string' && picked.trim() !== '') {
              await commitPicked(picked)
              return
            }
            if (picked === null) return
          }
        } catch (caught) {
          // A transient gateway gap must not become an unescapable red error:
          // fall through to manual path entry with a neutral hint.
          console.warn('remote-dialog: directory picker unavailable:', caught)
          setHint(t('pickerFallback'))
        }
        setView('local')
      }, [props.ctx, commitPicked, t])

      const submitLocal = useCallback(async () => {
        if (localPath.trim() === '') { setError(t('pathRequired')); return }
        await commitPicked(localPath.trim())
      }, [localPath, commitPicked, t])

      const startEdit = useCallback(workspace => {
        setEditing(workspace)
        setForm({
          host: workspace.host || '',
          port: Number(workspace.port) || 22,
          username: workspace.username || 'root',
          authType: 'password',
          password: '',
          privateKeyPath: '',
          passphrase: '',
          remotePath: workspace.remotePath || '',
        })
        setView('edit')
        setError('')
        setHint('')
        setNotice('')
      }, [])

      const submitEdit = useCallback(async () => {
        if (editing === null) return
        setError('')
        if (String(form.host).trim() === '') { setError(t('hostRequired')); return }
        if (String(form.username).trim() === '') { setError(t('usernameRequired')); return }
        if (form.authType === 'password' && form.password === '') { setError(t('passwordRequired')); return }
        if (form.authType === 'privateKey' && form.privateKeyPath.trim() === '') { setError(t('passwordRequired')); return }
        if (String(form.remotePath || '').trim() === '') { setError(t('pathRequired')); return }
        setSaving(true)
        try {
          await api('update', { method: 'POST', body: { ...form, workspaceId: editing.id, remotePath: String(form.remotePath || '').trim() } })
          setNotice(t('updated'))
          setTimeout(() => window.location.reload(), 700)
        } catch (caught) {
          setError(caught.message || String(caught))
          setSaving(false)
        }
      }, [editing, form, t])

      const backToChoose = useCallback(() => {
        setView('choose')
        setEditing(null)
        setError('')
        setHint('')
        setNotice('')
      }, [])

      if (!open) return null

      const header = h('div', { style: theme.header },
        h('h2', { style: theme.title }, editing !== null ? t('editTitle') : t('title')),
        h('p', { style: theme.subtitle }, editing !== null ? t('editSubtitle') : t('subtitle')),
      )

      let body
      if (view === 'local') {
        body = h('div', { style: theme.body },
          h('label', { style: theme.label }, t('chooseLocalPath')),
          h('input', {
            style: theme.input, value: localPath, placeholder: 'D:\\projects\\app',
            onChange: event => setLocalPath(event.target.value),
            onKeyDown: event => { if (event.key === 'Enter') submitLocal() },
            autoFocus: true,
          }),
          h('p', { style: { ...theme.muted, margin: '8px 0 0', fontSize: 12 } }, t('localPathHint')),
          hint !== '' ? h('p', { style: theme.info }, hint) : null,
          error !== '' ? h('p', { style: theme.error }, error) : null,
        )
      } else if (view === 'browse') {
        body = h('div', { style: theme.body },
          h('div', { style: { ...theme.card, display: 'flex', alignItems: 'center', gap: 12 } },
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { style: { fontWeight: 600 } }, `${form.username}@${form.host}`),
              h('div', { style: { ...theme.muted, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' } },
                `${auth?.platform || ''} ${auth?.arch || ''} · node ${auth?.nodeVersion || '?'} · ${auth?.home || ''}`),
            ),
            h('button', { style: theme.danger, onClick: () => { setView('form'); setAuth(null); setEntries([]); setError('') } }, t('back')),
          ),
          h('label', { style: theme.label }, t('remotePath')),
          h('div', { style: { display: 'flex', gap: 8 } },
            h('input', {
              style: { ...theme.input, flex: 1 }, value: pathValue,
              onChange: event => setPathValue(event.target.value),
              onKeyDown: event => { if (event.key === 'Enter') openPath(pathValue.trim()) },
            }),
            h('button', { style: theme.button, onClick: () => openPath(pathValue.trim()) }, t('browse')),
            parentPath !== null ? h('button', { style: theme.button, onClick: () => openPath(parentPath) }, t('parent')) : null,
          ),
          h('div', { style: theme.crumb },
            h('span', { style: theme.muted }, currentPath || '/'),
            loading ? h('span', { style: theme.muted }, ` · ${t('loading')}`) : null,
          ),
          h('div', { style: theme.list },
            loading && entries.length === 0
              ? h('div', { style: { padding: 16, ...theme.muted } }, t('loading'))
              : entries.length === 0
                ? h('div', { style: { padding: 16, ...theme.muted } }, t('emptyDirectory'))
                : entries.map(entry => h(EntryRow, {
                  key: entry.path || entry.name, entry,
                  onOpen: selected => openPath(selected.path || childPath(currentPath, selected.name)),
                })),
          ),
          error !== '' ? h('p', { style: theme.error }, error) : null,
          notice !== '' ? h('p', { style: theme.success }, notice) : null,
        )
      } else if (view === 'form' || view === 'edit') {
        body = h('div', { style: theme.body },
          h('div', null,
            h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 110px', gap: 12 } },
              h('div', null, h('label', { style: theme.label }, t('host')), h('input', { style: theme.input, value: form.host, placeholder: '10.0.0.5', onChange: event => setForm(value => ({ ...value, host: event.target.value })), autoFocus: true })),
              h('div', null, h('label', { style: theme.label }, t('port')), h('input', { style: theme.input, type: 'number', value: form.port, onChange: event => setForm(value => ({ ...value, port: Number(event.target.value) || 22 })) })),
            ),
            h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 } },
              h('div', null, h('label', { style: theme.label }, t('username')), h('input', { style: theme.input, value: form.username, onChange: event => setForm(value => ({ ...value, username: event.target.value })) })),
              h('div', null, h('label', { style: theme.label }, t('auth')), h('select', {
                style: theme.input, value: form.authType,
                onChange: event => setForm(value => ({ ...value, authType: event.target.value })),
              },
                h('option', { value: 'password' }, t('password')),
                h('option', { value: 'privateKey' }, t('privateKey')),
              )),
            ),
            form.authType === 'password'
              ? h('div', null, h('label', { style: theme.label }, t('password')), h('input', { style: theme.input, type: 'password', value: form.password, onChange: event => setForm(value => ({ ...value, password: event.target.value })) }))
              : h('div', null,
                h('label', { style: theme.label }, t('keyPath')),
                h('input', { style: theme.input, value: form.privateKeyPath, placeholder: 'C:\\Users\\me\\.ssh\\id_ed25519', onChange: event => setForm(value => ({ ...value, privateKeyPath: event.target.value })) }),
                h('label', { style: theme.label }, t('passphrase')),
                h('input', { style: theme.input, type: 'password', value: form.passphrase, onChange: event => setForm(value => ({ ...value, passphrase: event.target.value })) }),
              ),
          ),
          view === 'edit'
            ? h('div', null,
              h('p', { style: { ...theme.muted, margin: '10px 0 0', fontSize: 12 } }, t('editCredentialsHint')),
              h('label', { style: theme.label }, t('editRemotePath')),
              h('input', { style: theme.input, value: form.remotePath || '', placeholder: '/home/user/project', onChange: event => setForm(value => ({ ...value, remotePath: event.target.value })) }),
            )
            : null,
          hint !== '' ? h('p', { style: theme.info }, hint) : null,
          error !== '' ? h('p', { style: theme.error }, error) : null,
        )
      } else {
        body = h('div', { style: theme.body },
          h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 } },
            h('button', {
              style: { ...theme.card, cursor: 'pointer', textAlign: 'left', color: 'inherit', font: 'inherit' },
              onClick: () => { setForm(value => ({ ...value, host: '', username: 'root', port: 22, password: '', privateKeyPath: '', passphrase: '', authType: 'password', remotePath: '' })); setEditing(null); setView('form'); setError(''); setHint('') },
            },
              h('div', { style: { fontWeight: 600 } }, `🖥  ${t('remote')}`),
              h('div', { style: { ...theme.muted, fontSize: 12, marginTop: 4 } }, t('remoteHint')),
            ),
            h('button', {
              style: { ...theme.card, cursor: 'pointer', textAlign: 'left', color: 'inherit', font: 'inherit' },
              onClick: chooseLocal,
            },
              h('div', { style: { fontWeight: 600 } }, `📁  ${t('local')}`),
              h('div', { style: { ...theme.muted, fontSize: 12, marginTop: 4 } }, t('localHint')),
            ),
          ),
          h('div', { style: { marginTop: 18 } },
            h('div', { style: { fontSize: 12, ...theme.muted, marginBottom: 6 } }, t('saved')),
            saved.length === 0
              ? h('div', { style: { ...theme.muted, fontSize: 13 } }, t('noSaved'))
              : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, saved.map(workspace => h('div', {
                key: workspace.id, style: { ...theme.card, display: 'flex', alignItems: 'center', gap: 10 },
              },
                h('div', { style: { flex: 1, minWidth: 0 } },
                  h('div', { style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, workspace.title || workspace.remotePath),
                  h('div', { style: { ...theme.muted, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `${workspace.username}@${workspace.host}:${workspace.remotePath}${workspace.detached === true ? ` · ${t('detached')}` : ''}`),
                ),
                h('button', { style: theme.primary, onClick: () => useSaved(workspace) }, t('use')),
                h('button', { style: theme.button, onClick: () => startEdit(workspace) }, t('edit')),
                h('button', { style: theme.danger, onClick: () => removeSaved(workspace) }, t('remove')),
              ))),
          ),
          error !== '' ? h('p', { style: theme.error }, error) : null,
        )
      }

      const footer = h('div', { style: theme.footer },
        h('button', { style: theme.button, onClick: onCancel, disabled: busy || saving }, t('cancel')),
        view === 'local' || view === 'edit'
          ? h('button', { style: theme.button, onClick: backToChoose, disabled: saving }, t('back'))
          : null,
        view === 'form'
          ? h('button', { style: theme.primary, onClick: connect, disabled: loading || busy }, loading ? t('connecting') : t('connect'))
          : view === 'edit'
            ? h('button', { style: theme.primary, onClick: submitEdit, disabled: loading || saving || busy }, saving ? t('savingConnection') : t('saveConnection'))
            : view === 'browse'
              ? h('button', { style: theme.primary, onClick: useCurrentFolder, disabled: loading || saving || busy }, saving ? t('saving') : t('useFolder'))
              : view === 'local'
                ? h('button', { style: theme.primary, onClick: submitLocal, disabled: saving }, saving ? t('registering') : t('useFolder'))
                : null,
      )

      return h('dialog', {
        ref: dialogRef,
        style: theme.panel,
        onCancel: event => { event.preventDefault(); if (!busy && !saving) onCancel() },
        onClick: event => { if (event.target === event.currentTarget && !busy && !saving) onCancel() },
      },
        header,
        body,
        footer,
      )
    }

    /** A small composer badge that tells the user where the Session runs. */
    function RemoteSessionBadge({ sessionId }) {
      const [info, setInfo] = useState(null)
      useEffect(() => {
        let cancelled = false
        if (sessionId === undefined) return () => { cancelled = true }
        api(`session?sessionId=${encodeURIComponent(sessionId)}`)
          .then(value => { if (!cancelled) setInfo(value.workspace || null) })
          .catch(() => {})
        return () => { cancelled = true }
      }, [sessionId])
      if (info === null || info === undefined) return null
      return h('div', {
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 6, padding: '3px 8px', borderRadius: 999,
          border: '1px solid var(--dsw-alias-border-secondary, rgba(255,255,255,.12))',
          color: 'var(--dsw-alias-text-secondary, #aaa)', fontSize: 11,
        },
        title: info.remotePath,
      }, h('span', { 'aria-hidden': true }, '⇄'), h('span', null, `remote: ${info.remotePath}`))
    }

    /**
     * Banner in the conversation composer for a lost remote SSH connection.
     * While the Host retries it shows the reconnect attempt; when the 10 second
     * window fails it offers a manual "Reconnect" button.
     */
    function RemoteConnectionNotice({ sessionId, t }) {
      const [connection, setConnection] = useState(null)
      const [workspace, setWorkspace] = useState(null)
      const [busy, setBusy] = useState(false)
      const [failure, setFailure] = useState(null)
      const [showRestored, setShowRestored] = useState(false)
      const previousStatus = useRef('connected')
      const restoredTimer = useRef(null)

      useEffect(() => {
        if (sessionId === undefined || sessionId === null || sessionId === '') return undefined
        let cancelled = false
        let timer = null
        let stopped = false
        const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
        const clearTimer = () => { if (timer !== null) { clearTimeout(timer); timer = null } }
        const schedule = delay => {
          clearTimer()
          if (cancelled || stopped || !visible()) return
          timer = setTimeout(poll, delay)
        }
        async function poll() {
          if (cancelled) return
          let keepPolling = true
          try {
            const payload = await api(`connection?sessionId=${encodeURIComponent(sessionId)}`)
            if (cancelled) return
            const nextWorkspace = payload.workspace || null
            setWorkspace(current => JSON.stringify(current) === JSON.stringify(nextWorkspace) ? current : nextWorkspace)
            const next = payload.connection || null
            if (next === null) {
              setConnection(null)
              stopped = true
              keepPolling = false
              return
            }
            const prior = previousStatus.current
            if (prior !== 'connected' && next.status === 'connected') {
              setShowRestored(true)
              if (restoredTimer.current !== null) clearTimeout(restoredTimer.current)
              restoredTimer.current = setTimeout(() => setShowRestored(false), 5000)
            } else if (next.status !== 'connected') {
              setShowRestored(false)
            }
            previousStatus.current = next.status
            setConnection(current => JSON.stringify(current) === JSON.stringify(next) ? current : next)
            if (next.status === 'connected') setFailure(null)
          } catch {
            // Keep the last known state; a Host restart clears the notice.
          } finally {
            // Local Sessions have no remote connection: stop polling for good.
            // Remote Sessions poll slowly while healthy and fast while recovering,
            // and pause entirely while the page is hidden.
            if (!cancelled && keepPolling) schedule(previousStatus.current === 'connected' ? 10000 : 1000)
          }
        }
        const onVisibility = () => {
          if (visible()) poll()
          else clearTimer()
        }
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        poll()
        return () => {
          cancelled = true
          clearTimer()
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
          if (restoredTimer.current !== null) clearTimeout(restoredTimer.current)
        }
      }, [sessionId])

      async function reconnect() {
        if (busy) return
        setBusy(true)
        setFailure(null)
        try {
          const payload = await api('reconnect', { method: 'POST', body: { sessionId } })
          const next = payload.connection || null
          if (next !== null) {
            setConnection(next)
            previousStatus.current = next.status
            if (next.status === 'connected') {
              setShowRestored(true)
              if (restoredTimer.current !== null) clearTimeout(restoredTimer.current)
              restoredTimer.current = setTimeout(() => setShowRestored(false), 5000)
            } else if (next.error?.message) {
              setFailure(`${t('reconnectFailed')}${next.error.message}`)
            }
          }
        } catch (error) {
          setFailure(`${t('reconnectFailed')}${error?.message || String(error)}`)
        } finally {
          setBusy(false)
        }
      }

      if (workspace === null || connection === null) return null
      const base = {
        display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
        margin: '8px auto 0', padding: '8px 12px', borderRadius: 10, fontSize: 12.5, lineHeight: 1.45,
        width: '100%', boxSizing: 'border-box',
      }
      if (connection.status === 'connected') {
        if (!showRestored) return null
        return h('div', { style: { ...base, border: '1px solid rgba(40,180,100,.42)', background: 'rgba(40,180,100,.12)', color: 'var(--dsw-alias-text-primary, #f4f4f4)' }, role: 'status' },
          h('span', { 'aria-hidden': true }, '✓'),
          h('span', null, t('reconnected')),
        )
      }
      if (busy || connection.status === 'reconnecting') {
        return h('div', { style: { ...base, border: '1px solid rgba(245,166,35,.45)', background: 'rgba(245,166,35,.12)', color: 'var(--dsw-alias-text-primary, #f4f4f4)' }, role: 'status' },
          h('span', { 'aria-hidden': true }, '⟳'),
          h('span', { style: { flex: '1 1 auto' } }, busy ? t('reconnectInProgress') : `${t('reconnecting')}${t('reconnectAutoHint')}`),
          h('span', { style: { color: 'var(--dsw-alias-text-secondary, #aaa)', fontSize: 11.5 } }, t('reconnectInterrupted')),
        )
      }
      const failureText = failure !== null
        ? failure
        : connection.error?.message
          ? `${t('connectionError')}${connection.error.message}`
          : null
      return h('div', { style: { ...base, border: '1px solid rgba(220,60,60,.45)', background: 'rgba(220,60,60,.12)', color: 'var(--dsw-alias-text-primary, #f4f4f4)' }, role: 'alert' },
        h('span', { 'aria-hidden': true }, '⚠'),
        h('div', { style: { flex: '1 1 220px', minWidth: 0 } },
          h('div', { style: { fontWeight: 600 } }, t('reconnectRequired')),
          h('div', { style: { color: 'var(--dsw-alias-text-secondary, #aaa)', fontSize: 11.5, marginTop: 2 } }, t('reconnectInterrupted')),
          failureText === null ? null : h('div', { style: { color: '#ff9f9f', fontSize: 11.5, marginTop: 2, whiteSpace: 'pre-wrap' } }, failureText),
        ),
        h('button', {
          type: 'button',
          onClick: reconnect,
          disabled: busy,
          style: {
            padding: '6px 13px', borderRadius: 7, border: '1px solid transparent',
            background: 'var(--dsw-alias-accent, #4d7cfe)', color: '#fff', font: 'inherit',
            cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.7 : 1, whiteSpace: 'nowrap',
          },
        }, t('reconnect')),
      )
    }

    return {
      inject: ['slots', 'locale', 'inputTriggers'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'remote-dialog: dictionaries')
        const t = ctx.locale.bind(NS)

        // DSH 0.4 declares a fourth hole, workspace.dialogs.directoryFlow, for
        // the Edit workspace dialog's "Add folder". That owner appends a local
        // folder to an existing workspace environment instead of creating a
        // workspace, so it is intentionally left to the shipped local picker.
        const holes = [
          'sidebar.workspaces.directoryFlow',
          'conversation.hero.workspace.directoryFlow',
          'workspace.picker.directoryFlow',
        ]
        for (const hole of holes) {
          // A lower number has higher shadowing priority. Shadow the shipped
          // directory-picker outlet (priority 0) so Add workspace reaches this
          // combined local/remote flow instead of the local-only chooser. Each
          // hole owns its own effect and tolerates a conflicting registration
          // (for example a second copy of this plugin loaded from another
          // profile path): one failed surface must not unpack the others.
          try {
            ctx.effect(() => ctx.slots.inject(hole, () => ctx.slots.register(
              { name: hole, priority: -100 },
              props => h(RemoteWorkspaceFlow, { ...props, t, ctx }),
            )), `remote-dialog: ${hole}`)
          } catch (caught) {
            console.warn(`remote-dialog: cannot occupy ${hole}:`, caught)
          }
        }

        try {
          ctx.effect(() => ctx.slots.inject('conversation.composer.dock', () => {
            // Each registration is independent: a conflict on one must not drop the other.
            const registrations = []
            const add = (definition, renderer) => {
              try {
                registrations.push(ctx.slots.register(definition, renderer))
              } catch (caught) {
                console.warn(`remote-dialog: cannot register ${definition.id}:`, caught)
              }
            }
            add({
              name: 'conversation.composer.dock', id: 'remote-dialog-badge', order: 40,
            }, props => {
              const sessionId = props.sessionId || props.session?.sessionId
              return h(RemoteSessionBadge, { sessionId })
            })
            add({
              name: 'conversation.composer.dock', id: 'remote-dialog-connection', order: 30,
            }, props => {
              const sessionId = props.sessionId || props.session?.sessionId
              return h(RemoteConnectionNotice, { sessionId, t })
            })
            return () => {
              for (const registration of registrations) {
                try {
                  if (typeof registration === 'function') registration()
                  else registration?.dispose?.()
                } catch {
                  // ignore conflicting teardown
                }
              }
            }
          }), 'remote-dialog: composer badge and connection notice')
        } catch (caught) {
          console.warn('remote-dialog: cannot occupy conversation.composer.dock:', caught)
        }

        const source = {
          trigger: '@',
          name: 'remote-dialog',
          order: 20,
          showGroupTitle: false,
          async candidates(session, request) {
            const response = await fetch(
              `${API}/mentions?sessionId=${encodeURIComponent(session.sessionId)}&q=${encodeURIComponent(request.query)}`,
              { credentials: 'same-origin', signal: request.signal, headers: { accept: 'application/json' } },
            )
            const payload = await response.json().catch(() => null)
            if (payload?.ok !== true) return []
            const workspaceRoot = typeof payload.value?.workspace?.root === 'string' ? payload.value.workspace.root : ''
            const items = Array.isArray(payload.value?.items) ? payload.value.items : []
            // Local rows name the entry and describe its parent; a drilled listing
            // has the breadcrumb for that context, so it drops the duplicate.
            const withLocation = !(request.drilled === true && request.query.includes('/'))
            const rows = []
            for (const item of items) {
              if (typeof item?.path !== 'string' || item.path === '') continue
              const directory = item.kind === 'directory'
              const relative = item.path.replace(/^\/+/u, '')
              const mention = mentionText(relative, directory)
              if (mention === undefined) continue
              const parts = pathParts(relative)
              if (parts.name === '') continue
              rows.push({
                name: `${parts.name}${directory ? '/' : ''}`,
                ...(withLocation && parts.parent !== '' ? { description: parts.parent } : {}),
                icon: directory ? 'folder' : 'file',
                section: t('files'),
                value: JSON.stringify({ path: relative, kind: directory ? 'directory' : 'file', root: workspaceRoot }),
                ...(directory ? { drill: true } : {}),
              })
            }
            return rows
          },
          header(session, request) {
            if (request.drilled !== true) return undefined
            const query = String(request.query || '').replace(/^\/+/u, '')
            const slash = query.lastIndexOf('/')
            if (slash < 0) return undefined
            const segments = query.slice(0, slash).split('/').filter(segment => segment !== '')
            const crumbValue = statePath => JSON.stringify({ path: statePath, kind: 'directory', root: '' })
            const crumbs = [{ label: t('crumbRoot'), value: crumbValue('') }]
            let prefix = ''
            for (const [index, segment] of segments.entries()) {
              prefix = `${prefix}${segment}/`
              crumbs.push({
                label: segment,
                value: crumbValue(prefix),
                ...(index === segments.length - 1 ? { current: true } : {}),
              })
            }
            return crumbs
          },
          onPick(pick) {
            let item
            try { item = JSON.parse(pick.candidate.value || '{}') } catch { return undefined }
            const relative = typeof item.path === 'string' ? item.path.replace(/^\/+/u, '') : ''
            const directory = item.kind === 'directory'
            if (relative === '') return pick.action === 'drill' ? { text: '@', continue: true } : undefined
            if (directory && pick.action === 'drill') {
              const text = mentionText(relative, true)
              return text === undefined ? undefined : { text, continue: true }
            }
            const rootPath = typeof item.root === 'string' ? item.root : ''
            const absolute = absoluteMentionPath(rootPath, relative)
            const ref = mentionText(absolute, directory)
            if (ref === undefined) return undefined
            const parts = pathParts(relative)
            return {
              insert: {
                source: 'remote-dialog',
                ref,
                label: directory ? `${parts.name}/` : parts.name,
                appearance: directory ? 'folder' : 'file',
                clipboardText: ref,
              },
            }
          },
          openReference() { return false },
          codec: {
            clipboardText(ref) { return ref },
            serialize(ref) { return Promise.resolve(ref) },
          },
        }
        try {
          ctx.effect(() => ctx.inputTriggers.registerSource(source), 'remote-dialog: @ source')
        } catch (caught) {
          console.warn('remote-dialog: cannot register the @ source:', caught)
        }
      },
      /** Test-only helpers; the DSH module loader only reads `inject` and `apply`. */
      __testing__: { isTransientGatewayError, registerWorkspacePath, retryDelay },
    }
  },
})
