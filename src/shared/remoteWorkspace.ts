/** 新建时的配置、原生读取与缓存提示，仅供显示。 */
export interface InitialControls {
  mode?: string
  model?: string
  /** 创建期间从同一已核验窗格读到的原生型号，后续以当前会话读数为准。 */
  observedModel?: string
  effort?: string
  /** 来自远端配置的候选，空清单表示配置未提供候选。 */
  modelOptions?: string[]
  /** 已核对启动参数和可读设置，缺少显式值时可显示「默认」。 */
  modelDefault?: true
  effortDefault?: true
  catalog?: InitialControlCatalog
}

export interface InitialControlCatalog {
  scope: string
  expires: { model?: number; effort?: number }
  model?: string[]
  modelTypes?: (string | null)[]
  effort?: string[]
  effortModel?: string
  effortModelSource?: 'native' | 'configured'
}

export function validInitialCatalogScope(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value)
}

export function validInitialCatalogModel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 96 &&
    value.trim() === value && !/[\x00-\x1f\x7f]/.test(value)
}

function initialCatalog(value: unknown): InitialControlCatalog | undefined {
  const input = value as Partial<InitialControlCatalog> | undefined
  if (!validInitialCatalogScope(input?.scope) || !input.expires) return
  const catalog: InitialControlCatalog = { scope: input.scope, expires: {} }
  const choices = (items: unknown): items is string[] => Array.isArray(items) && items.length > 0 &&
    items.length <= 24 && new Set(items).size === items.length &&
    items.every(item => validInitialCatalogModel(item) && item.length <= 80)
  const expiry = (at: unknown): at is number => typeof at === 'number' && Number.isFinite(at) && at > 0
  if (choices(input.model) && expiry(input.expires.model)) {
    catalog.model = input.model
    catalog.expires.model = input.expires.model
    const types = input.modelTypes
    if (Array.isArray(types) && types.length === input.model.length && types.every(t => t === null ||
      validInitialCatalogModel(t) && /^(?:(?:Claude )?[A-Z][A-Za-z]{1,23} \d+(?:\.\d+){0,2}|[\w][\w.:/-]*)$/.test(t)))
      catalog.modelTypes = types
  }
  if (choices(input.effort) && expiry(input.expires.effort) && validInitialCatalogModel(input.effortModel)) {
    catalog.effort = input.effort
    catalog.effortModel = input.effortModel
    if (input.effortModelSource === 'native' || input.effortModelSource === 'configured')
      catalog.effortModelSource = input.effortModelSource
    catalog.expires.effort = input.expires.effort
  }
  if (catalog.model || catalog.effort) return catalog
}

const displayModel = /^(?:claude-(?:opus|sonnet|haiku|fable)-[0-9]{1,2}(?:-[0-9]{1,2})?(?:(?:-|@)[0-9]{8})?|opus|sonnet|haiku|fable|opusplan)(?:\[1m\])?$/
const isDisplayModel = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 64 && !/[\r\n]/.test(value) && displayModel.test(value)

export function isConfiguredCatalogModel(value: unknown): value is string {
  return isDisplayModel(value) && value.startsWith('claude-')
}

export function initialControls(value: unknown): InitialControls | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const fields = value as Record<string, unknown>
  const controls: InitialControls = {}
  if (typeof fields.mode === 'string' && /^(?:default|manual|acceptEdits|plan|auto|bypassPermissions|dontAsk)$/.test(fields.mode))
    controls.mode = fields.mode
  if (isDisplayModel(fields.model)) controls.model = fields.model
  if (validInitialCatalogModel(fields.observedModel)) controls.observedModel = fields.observedModel
  if (Array.isArray(fields.modelOptions))
    controls.modelOptions = [...new Set(fields.modelOptions.filter(isDisplayModel))].slice(0, 32)
  if (typeof fields.effort === 'string' && /^(?:low|medium|high|xhigh|max|auto)$/.test(fields.effort))
    controls.effort = fields.effort
  if (!controls.model && fields.modelDefault === true) controls.modelDefault = true
  if (!controls.effort && fields.effortDefault === true) controls.effortDefault = true
  const catalog = initialCatalog(fields.catalog)
  if (catalog) controls.catalog = catalog
  return controls
}

export interface RemoteBinding {
  host: string
  session: string
  root?: string
  attachmentRoot?: string | null
  identity?: string // tmux server pid, session id and creation time; confirmed by an attached client
  claudeSessionId?: string
  initialControls?: InitialControls
}
export interface RemoteBlockInstance {
  pid: number
  start?: string
  status?: string | null
  updatedAt?: number | null
  canonical?: boolean
  switched?: boolean
  orphan?: boolean
  detachedTmux?: boolean
  quietClients?: boolean
  attachedClients?: number
  target?: { key: string; sid: string; win: string; pane: string; dead: string; name: string } | null
}
export interface RemoteStatus {
  phase: 'connecting' | 'connected' | 'waiting' | 'paused'
  creating?: true
  reason?: string
  identity?: string
  clientToken?: string
  missingTmux?: true
  blockKind?: 'unmapped' | 'conflict' | 'uncertain'
  blockPids?: number[]
  blockInstances?: RemoteBlockInstance[]
}
export function terminalReady(pane?:{ptyId:number|null;remote?:RemoteBinding;remoteStatus?:RemoteStatus}|null):boolean{
  if(!pane||pane.ptyId==null)return false
  if(!pane.remote)return true
  const status=pane.remoteStatus
  return !!(status?.phase==='connected'&&status.identity&&status.clientToken&&(!pane.remote.identity||pane.remote.identity===status.identity))
}
export type FileDirectory = { key: string; connection: string; host: string; root?: string; cwd?: string; error?: string; loginFallback?: boolean }

export function projectPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && value.length <= 2048 &&
    value.split('/').some(p => p && p !== '.') && !value.split('/').includes('..') &&
    !/[\x00-\x1f\x7f]/.test(value)
}
export function binding(value: unknown): RemoteBinding {
  const v = value as Partial<RemoteBinding> | null
  if (
    !v ||
    typeof v.host !== 'string' ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9@_.-]{0,254}$/.test(v.host) ||
    typeof v.session !== 'string' ||
    !/^[\p{L}\p{N}_][\p{L}\p{N} '&_-]{0,199}$/u.test(v.session)
  )
    throw Error('请输入 SSH 主机别名和准确的 tmux 会话名')
  if (
    v.root &&
    !projectPath(v.root)
  )
    throw Error('请输入 SSH 宿主机上的项目绝对路径（不能是根目录）')
  if (v.identity && !/^\d+:\$\d+:\d+$/.test(v.identity)) throw Error('无效的 tmux 身份')
  if (v.claudeSessionId && !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v.claudeSessionId))
    throw Error('无效的 Claude 会话 ID')
  return {
    host: v.host,
    session: v.session,
    root: v.root || undefined,
    ...(v.attachmentRoot===null || projectPath(v.attachmentRoot)?{attachmentRoot:v.attachmentRoot}:{}),
    identity: v.identity || undefined,
    claudeSessionId: v.claudeSessionId || undefined,
  }
}

export function newClaudeBinding(value: unknown): RemoteBinding {
  const remote = binding(value)
  const controls = initialControls((value as Partial<RemoteBinding>).initialControls)
  return controls ? { ...remote, initialControls: controls } : remote
}

// Older snapshots sometimes contain only a literal attach command. Extract data, never replay shell text.
export function directAttachTarget(command: unknown): RemoteBinding | undefined {
  if (typeof command !== 'string' || command.length > 1024 || /[\r\n]/.test(command)) return
  const m = /^ssh(?:\.exe)?[ \t]+-tt?[ \t]+('[\w@.-]+'|[\w@.-]+)[ \t]+(.+)$/i.exec(command.trim())
  if (!m) return
  const unquote = (s: string) => s.startsWith("'") && s.endsWith("'") ? s.slice(1,-1) : s
  const remoteCommand=unquote(m[2]).replaceAll("''","'")
  const target = /^(?:exec )?tmux (?:attach-session|attach|a) -t (?:'=?([^']+)'|"=?([^"]+)"|=?([\p{L}\p{N}_][\p{L}\p{N}_-]*))$/u.exec(remoteCommand)
  if (!target) return
  try { return binding({host:unquote(m[1]),session:target[1]??target[2]??target[3]}) } catch { return }
}

// Only recognize the published ServerSync envelope. Never reconstruct/replay its create branch on restore.
export function legacyLaunch(command: unknown, workspaceDirectory?: unknown, claudeSessionId?: unknown) {
  if (typeof command !== 'string' || command.length > 32768) return
  const parts = /^ssh -t '([^']+)' '((?:[^']|'')+)'$/.exec(command)
  if (!parts) return
  const script = parts[2].replace(/''/g, "'")
  const target = /^if tmux has-session -t '=([a-z0-9_-]+)' 2>\/dev\/null; then /.exec(script)
  const token = /'serversync-client:([0-9a-f]{32})'/.exec(script)?.[1]
  if (!target || !token) return
  try {
    // ServerSync quotes its host-side directory as one POSIX argument in the create branch.
    const dir = /; else mkdir -p ('(?:[^']|'\\'')*') && exec sh -c /.exec(script)?.[1]
    const root = dir?.slice(1, -1).replaceAll("'\\''", "'")
    const sid = typeof claudeSessionId === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(claudeSessionId)
      ? claudeSessionId : undefined
    return { remote: binding({ host: parts[1], session: target[1], claudeSessionId: sid,
      root: projectPath(workspaceDirectory) ? workspaceDirectory : projectPath(root) ? root : undefined }), token, script }
  } catch {
    return
  }
}
