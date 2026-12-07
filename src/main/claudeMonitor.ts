// Claude Code 用量监控 — 解析 ~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl
// 关键设计：每个 pane 绑定到 **一个具体的 sessionId（jsonl 文件）**，而非 cwd
// 这样上下文不会因为同目录多次启动 Claude 而错误累加

import { app, ipcMain, BrowserWindow } from 'electron'
import { open, readdir, readFile, stat } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'path'
import { homedir, tmpdir } from 'os'
import { clearPendingApprovals, pushBallEvent, getFloatingBallWindow } from './floatingBall'
import { parseRelayPayload, applyRelayPayload, updateRemoteContext, type RelayPayload } from './usageRelay'
import type { ControlUsage, ControlPhase, ControlQuota, VerifiedSessionContext } from '../shared/sessionControls'
import type { RemoteAttach } from './remoteAttach'

/** 远端（SSH）monitor 超过这么久没有收到回传就视为会话已结束 */
export const REMOTE_STALE_MS = 30 * 60 * 1000

/** 远端会话最近一次回传在此窗口内时，本地 bind 不得抢占；首要防线是 agentProcess.ts 里对远程启动器（ssh/wsl/…）的排除，此宽限是纵深防御 */
export const REMOTE_BIND_GRACE_MS = 60 * 1000

const DISCOVERY_MS = 3000
const STATE_HEARTBEAT_MS = 5000
const READ_CHUNK_BYTES = 256 * 1024
const READ_BUDGET_BYTES = 1024 * 1024
const MAX_LINE_LENGTH = 4 * 1024 * 1024

export interface ClaudeState {
  sessionId: string | null         // jsonl 文件名（去 .jsonl）
  jsonlPath: string | null

  model: string | null
  isWorking: boolean
  currentTool: string | null
  toolUseCount: number

  // Token 统计（累计本会话）
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreationTokens: number

  // 当前上下文窗口占用（最后一条 message 的 input + cache）
  contextTokens: number
  contextLimit: number             // 推断的窗口大小：200K / 1M

  // 来自 Stop hook 的更精确数据
  hookContextWindowSize?: number
  hookUsedPercentage?: number      // 0-100
  hookCostUsd?: number

  todos: { content: string; status: string }[]
  gitBranch: string | null

  // 远端（SSH）会话经 OSC 带内回传的额外信息
  source?: 'local' | 'remote'
  host?: string
  activeSubagents?: number
  remoteContext?: Pick<ControlUsage, 'percent'|'tokens'|'capacity'|'sampledAt'>
  remoteControl?: { usage:ControlUsage; quotas?:ControlQuota; mode?:string; modeAt:number; phase:ControlPhase; phaseAt?:number; activitySeq?:number; activityKind?:Exclude<RelayPayload['kind'],'status'>; connection?:string }
  rateLimits?: {
    fiveHour?: { usedPct: number; resetsAt: number | null }
    sevenDay?: { usedPct: number; resetsAt: number | null }
  }
}

export interface UsageSnapshot {
  timestamp: number
  contextTokens: number
  outputTokens: number
  cacheReadTokens: number
  costUsd: number | null
  toolName: string | null
}

interface PaneMonitor {
  paneId: number
  cwd: string
  jsonlPath: string | null
  filePos: number
  lastMtime: number
  fileIdentity?: string
  lastHookMtime?: number
  lastCheck: number
  nextDiscovery?: number
  reading?: boolean
  backlog?: boolean
  decoder?: StringDecoder
  partialLine?: string
  skippingLine?: boolean
  bindTime: number             // bind 时的时间戳，用于只查找此后创建的文件
  state: ClaudeState
  countedRequestIds: Set<string>
  locked: boolean
  usageHistory: UsageSnapshot[]  // 时序快照，最近 200 个数据点
  source: 'local' | 'remote'
  lastIngest: number             // 远端：最后一次收到 OSC 回传的时间
  lastWorkIngest: number         // 远端：最后一次收到工作类 OSC hook（prompt/pre_tool/post_tool/approval）的时间
  relayEvent?: { ts:number; frames:Set<string> }
}

const monitors = new Map<number, PaneMonitor>()
const managedPanes = new Map<number, {id:number; client:RemoteAttach; token?:string; generation?:string}>()
let subagentObserver: ((m: PaneMonitor) => void) | undefined

export function updateActiveSubagents(client: RemoteAttach, count: number) {
  const nextCount = Math.max(0, Math.floor(count))
  for (const [paneId, binding] of managedPanes) {
    if (binding.client !== client) continue
    let m = monitors.get(paneId)
    if (!m) {
      if (nextCount === 0) return
      m = newRemoteMonitor(paneId, '')
      if (client.target.claudeSessionId) m.state = { ...m.state, sessionId: client.target.claudeSessionId, source: 'remote', host: client.target.host }
    }
    if (m.source !== 'remote') continue
    if ((m.state.activeSubagents ?? 0) === nextCount) return
    m.state = { ...m.state, activeSubagents: nextCount }
    subagentObserver?.(m)
    return
  }
}

export function reconcileRemoteIdle(client: RemoteAttach, observedAt: number) {
  if (client.status.phase !== 'connected') return
  for (const [paneId, binding] of managedPanes) {
    if (binding.client !== client) continue
    const m = monitors.get(paneId)
    if (!m || m.source !== 'remote') return
    const busyControl = m.state.remoteControl?.phase === 'busy' || m.state.remoteControl?.phase === 'approval'
    if (!m.state.isWorking && !m.state.currentTool && !busyControl) return
    // 只有当空闲观测发起于最近一次工作类 OSC 之后，才判定当前工作状态已过时，避免清除刚启动的新回合。
    if (m.lastWorkIngest > observedAt) return
    const now = Date.now()
    const nextRemoteControl = m.state.remoteControl && busyControl
      ? {
          ...m.state.remoteControl,
          phase: 'idle' as const,
          phaseAt: now,
          activitySeq: (m.state.remoteControl.activitySeq ?? 0) + 1,
          activityKind: 'stop' as const,
        }
      : m.state.remoteControl
    m.state = {
      ...m.state,
      isWorking: false,
      currentTool: null,
      ...(nextRemoteControl ? { remoteControl: nextRemoteControl } : {}),
    }
    subagentObserver?.(m)
    return
  }
}

export function bindManagedContext(paneId:number, id:number, client:RemoteAttach) {
  const binding = {id,client}
  managedPanes.set(paneId,binding)
  monitors.delete(paneId)
  client.lifetime.signal.addEventListener('abort', () => {
    if (managedPanes.get(paneId) !== binding) return
    managedPanes.delete(paneId)
    monitors.delete(paneId)
  }, {once:true})
}

function newRemoteMonitor(paneId:number, cwd:string) {
  const monitor:PaneMonitor = {
    paneId, cwd, jsonlPath:null, filePos:0, lastMtime:0, lastCheck:0, bindTime:Date.now(),
    state:emptyState(), countedRequestIds:new Set(), locked:true, usageHistory:[], source:'remote', lastIngest:0, lastWorkIngest:0,
  }
  monitors.set(paneId,monitor)
  return monitor
}

export function receiveVerifiedContext(sample:VerifiedSessionContext) {
  for (const [paneId, binding] of managedPanes) {
    if (binding.id !== sample.id) continue
    const {client} = binding
    if (client.status.phase !== 'connected' || client.status.clientToken !== sample.token ||
        client.status.identity !== sample.identity || client.target.claudeSessionId !== sample.sid ||
        client.target.host !== sample.host) return
    let m = monitors.get(paneId)
    if (binding.token === sample.token && binding.generation && binding.generation !== sample.generation) {
      if (Number(sample.generation.split(':')[1]) < Number(binding.generation.split(':')[1])) return
      m = undefined
    }
    binding.generation = sample.generation
    binding.token = sample.token
    if (m?.state.remoteControl?.connection !== sample.token) m = undefined
    if (!m) {
      m = newRemoteMonitor(paneId,'')
      applyRelayPayload(m.state,{v:1,kind:'status',sid:sample.sid,host:sample.host,cwd:'',ts:0,connection:sample.token})
    }
    const prior = m.state.remoteContext
    // 屏幕只提供比例。只有同一次且数值一致的状态文件才可补充 token 明细。
    const same = prior?.sampledAt === sample.sampledAt && prior.percent === sample.percent
    const state = {...m.state}
    updateRemoteContext(state,{percent:sample.percent,sampledAt:sample.sampledAt,
      tokens:same ? prior.tokens : null,capacity:same ? prior.capacity : null},sample.source === 'screen')
    if (state.remoteContext !== prior) m.state = state
    m.lastIngest = Date.now()
    return
  }
}

function currentMonitor(paneId:number) {
  const monitor = monitors.get(paneId)
  const client = managedPanes.get(paneId)?.client
  if (client && (client.status.phase !== 'connected' || client.status.clientToken !== monitor?.state.remoteControl?.connection)) {
    monitors.delete(paneId)
    return
  }
  return monitor
}

// 主窗口当前活跃的 pane；悬浮球优先显示它的会话
let activePaneId: number | null = null

function emptyState(): ClaudeState {
  return {
    sessionId: null,
    jsonlPath: null,
    model: null,
    isWorking: false,
    currentTool: null,
    toolUseCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    contextTokens: 0,
    contextLimit: 1_000_000,
    todos: [],
    gitBranch: null,
  }
}

function encodeCwd(cwd: string): string {
  // Claude Code 的项目目录命名：非字母数字 → '-'
  let s = cwd
  if (s.startsWith('\\\\?\\')) s = s.slice(4)
  let result = ''
  for (const ch of s) {
    if (/[A-Za-z0-9.]/.test(ch)) result += ch
    else result += '-'
  }
  return result
}

interface SessionFile { path:string; mtime:number; birth:number }
const discoveries = new Map<string, {until:number; files:Promise<SessionFile[]>}>()

async function entries(dir:string) {
  try { return await readdir(dir,{withFileTypes:true}) } catch { return [] }
}

function sessionFiles(key:string, directories:()=>Promise<string[]>) {
  const cached=discoveries.get(key)
  if (cached && cached.until>Date.now()) return cached.files
  const result={until:Infinity,files:scan()}
  discoveries.set(key,result)
  return result.files

  async function scan() {
    const files:SessionFile[]=[]
    for (const dir of await directories()) {
      const names=(await entries(dir)).filter(e=>!e.isDirectory() && e.name.endsWith('.jsonl'))
      // 每组只提交有限的磁盘请求，让其它使用文件系统的 IPC 也能继续完成。
      for (let at=0; at<names.length; at+=8) {
        const batch=await Promise.all(names.slice(at,at+8).map(async entry=>{
          const file=join(dir,entry.name)
          try {
            const st=await stat(file)
            if (st.isFile() && st.size>0)return {path:file,mtime:st.mtimeMs,birth:st.birthtimeMs||st.mtimeMs}
          } catch {}
        }))
        for (const file of batch)if (file)files.push(file)
      }
    }
    result.until=Date.now()+DISCOVERY_MS
    return files
  }
}

async function codexDirectories() {
  const dirs:string[]=[]
  const dated=async (dir:string,pattern:RegExp,count:number)=>(await entries(dir))
    .filter(e=>e.isDirectory() && pattern.test(e.name)).map(e=>e.name).sort().reverse().slice(0,count)
  for (const root of ['.codex','.codex-internal'].map(dir=>join(homedir(),dir,'sessions'))) {
    for (const year of await dated(root,/^\d{4}$/,2)) {
      const yearDir=join(root,year)
      for (const month of await dated(yearDir,/^\d{2}$/,2)) {
        const monthDir=join(yearDir,month)
        for (const day of await dated(monthDir,/^\d{2}$/,3))dirs.push(join(monthDir,day))
      }
    }
  }
  return dirs
}

function normalizedCwd(cwd:string) {
  const normalized=cwd.replace(/[\\/]+$/,'')
  return process.platform==='win32'?normalized.toLowerCase():normalized
}

async function findSession(monitor:PaneMonitor, live:()=>boolean) {
  const encoded=encodeCwd(monitor.cwd), home=homedir()
  const [claude,codex]=await Promise.all([
    sessionFiles('claude:'+encoded,async()=>['.claude-internal','.claude'].map(dir=>join(home,dir,'projects',encoded))),
    sessionFiles('codex',codexDirectories),
  ])
  let newest:SessionFile|undefined, fresh:SessionFile|undefined
  for (const file of claude) {
    if (!newest || file.mtime>newest.mtime)newest=file
    if (file.birth>monitor.bindTime && (!fresh || file.birth>fresh.birth))fresh=file
  }
  const best=fresh??newest
  const newer=codex.filter(f=>f.mtime>=monitor.bindTime && (!best || f.mtime>best.mtime))
    .sort((a,b)=>b.mtime-a.mtime)
  for (const file of newer) {
    if (!live())return
    const cwd=await readCodexSessionCwd(file.path)
    if (cwd && normalizedCwd(cwd)===normalizedCwd(monitor.cwd))return file.path
  }
  return best?.path
}

async function readCodexSessionCwd(file:string):Promise<string|undefined> {
  try {
    const fd=await open(file,'r')
    try {
      const buf=Buffer.alloc(16*1024)
      const {bytesRead}=await fd.read(buf,0,buf.length,0)
      const first=buf.subarray(0,bytesRead).toString('utf8').split('\n',1)[0]
      const row=JSON.parse(first)
      if (row?.type==='session_meta' && typeof row.payload?.cwd==='string')return row.payload.cwd
    } finally { await fd.close() }
  } catch {}
}

function inferContextLimit(model: string | null, contextTokens: number, settingsModel: string | null): number {
  // 如果实测 token 超过 200K，必然是大窗口
  if (contextTokens > 200_000) return 1_000_000

  // Codex 类模型用自己报告的窗口（由 token_count 的 model_context_window 设置）
  // 如果 contextLimit 已被 Codex parser 设为非默认值，直接返回
  // (此函数只在 Claude 模式下覆盖 contextLimit)

  // 优先从 settings.json 读取用户选择的模型
  if (settingsModel && is1MModel(settingsModel)) return 1_000_000

  // 退而求其次，看 jsonl 中的 model 字段
  if (model && is1MModel(model)) return 1_000_000

  // 如果明确检测到旧小模型（haiku-3, sonnet-3.5 旧版等），才返回 200K
  if (model && /haiku-3|sonnet-3\.5|claude-3-/.test(model)) return 200_000

  // 默认 1M（当前所有 Claude 4.x 模型都是 1M 窗口）
  return 1_000_000
}

// 判断模型是否是 1M 上下文窗口
function is1MModel(model: string): boolean {
  if (model.includes('[1m]') || model.includes('1m')) return true
  if (model.includes('opus')) return true
  if (/claude-sonnet-4|claude-4|sonnet-4/i.test(model)) return true
  if (/1000k|1024k/i.test(model)) return true
  return false
}

// 与会话目录分开缓存，避免多个本机窗格在同一拍重复读取设置。
let settingsModelCache: {until:number; model:Promise<string|null>}|undefined
function readSettingsModel() {
  if (settingsModelCache && settingsModelCache.until>Date.now())return settingsModelCache.model
  const model=load()
  settingsModelCache={until:Date.now()+DISCOVERY_MS,model}
  return model

  async function load() {
    for (const dir of ['.claude-internal','.claude']) {
      try {
        const obj=JSON.parse(await readFile(join(homedir(),dir,'settings.json'),'utf8'))
        if (typeof obj?.model==='string' && obj.model)return obj.model
      } catch {}
    }
    return null
  }
}

async function readHookData(monitor:PaneMonitor,mtime:number):Promise<any|null> {
  try {
    const path=join(tmpdir(),'ccmux_hud.json')
    const modified=(await stat(path)).mtimeMs
    if (modified===monitor.lastHookMtime || modified<monitor.bindTime || modified<mtime)return null
    const sample=JSON.parse(await readFile(path,'utf8'))
    monitor.lastHookMtime=modified
    return sample
  } catch { return null }
}

function processJsonlLine(line: string, state: ClaudeState, countedReqs: Set<string>) {
  let obj: any
  try {
    obj = JSON.parse(line)
  } catch {
    return
  }

  if (!obj || typeof obj!=='object' || obj.isSidechain) return
  if (obj.subtype === 'compact_boundary' || obj.isCompactSummary) {
    state.inputTokens = state.contextTokens = 0
    state.hookUsedPercentage = 0
    return
  }

  // model
  if (obj.model && typeof obj.model === 'string') {
    state.model = obj.model
  }
  if (obj.message?.model && typeof obj.message.model === 'string') {
    state.model = obj.message.model
  }

  // git_branch
  if (obj.gitBranch && typeof obj.gitBranch === 'string') {
    state.gitBranch = obj.gitBranch
  }

  // assistant message → 提取 token 用量 + tool_use
  if (obj.type === 'assistant' && obj.message) {
    const usage = obj.message.usage
    const reqId = obj.requestId || obj.message.id
    if (usage && reqId && !countedReqs.has(reqId)) {
      countedReqs.add(reqId)
      // output_tokens 是增量（每次请求产出的 token）→ 累加
      state.outputTokens += usage.output_tokens || 0
      // cache 相关也是增量
      state.cacheReadTokens += usage.cache_read_input_tokens || 0
      state.cacheCreationTokens += usage.cache_creation_input_tokens || 0

      // input_tokens 是该请求的完整输入大小（system prompt + 历史 + 当前）
      // 取最新值而非累加 —— 它代表"当前上下文窗口占用量"
      state.inputTokens = usage.input_tokens || 0

      // 当前上下文 = 最新请求的 input_tokens（含 system + history + cache_read）
      state.contextTokens = (usage.input_tokens || 0)
        + (usage.cache_creation_input_tokens || 0)
        + (usage.cache_read_input_tokens || 0)
      state.hookUsedPercentage = state.contextTokens === 0 && usage.input_tokens === 0 ? 0 : undefined
    }

    // 检测 tool_use
    const content = obj.message.content
    if (Array.isArray(content)) {
      for (const item of content) {
        if (item?.type === 'tool_use') {
          state.currentTool = item.name
          state.toolUseCount += 1

          // TodoWrite 特殊处理
          if (item.name === 'TodoWrite' && Array.isArray(item.input?.todos)) {
            state.todos = item.input.todos.map((t: any) => ({
              content: t?.content || '',
              status: t?.status || 'pending',
            }))
          }
        }
      }
    }
    state.isWorking = false
  }

  // user message with tool_result → 工具完成
  if (obj.type === 'user' && obj.message?.content) {
    const content = obj.message.content
    if (Array.isArray(content) && content.some((c: any) => c?.type === 'tool_result')) {
      state.currentTool = null
    }
    // user message 发出后 → Claude 正在思考/处理
    state.isWorking = true
  }
}

// Codex JSONL 格式解析
function processCodexLine(line: string, state: ClaudeState) {
  let obj: any
  try {
    obj = JSON.parse(line)
  } catch {
    return
  }

  if (!obj || typeof obj!=='object') return

  // session_meta → 提取 model 和 cwd
  if (obj.type === 'session_meta' && obj.payload) {
    if (obj.payload.model_provider) {
      state.model = obj.payload.model_provider
    }
  }

  // turn_context → 更精确的 model 名
  if (obj.type === 'turn_context' && obj.payload) {
    if (obj.payload.model) state.model = obj.payload.model
  }

  // event_msg: token_count → 用量数据
  if (obj.type === 'event_msg' && obj.payload?.type === 'token_count') {
    const info = obj.payload.info
    if (info) {
      const total = info.total_token_usage
      const last = info.last_token_usage
      if (total) {
        state.outputTokens = total.output_tokens || 0
        state.cacheReadTokens = total.cached_input_tokens || 0
      }
      if (last) {
        // last_token_usage = 当前请求的 context 大小
        state.contextTokens = (last.input_tokens || 0) + (last.cached_input_tokens || 0)
        state.inputTokens = last.input_tokens || 0
      }
      if (info.model_context_window) {
        state.contextLimit = info.model_context_window
      }
    }
    state.isWorking = false
  }

  // event_msg: task_started → 正在工作
  if (obj.type === 'event_msg' && obj.payload?.type === 'task_started') {
    state.isWorking = true
  }

  // event_msg: task_complete → 完成
  if (obj.type === 'event_msg' && obj.payload?.type === 'task_complete') {
    state.isWorking = false
    state.currentTool = null
  }

  // response_item: function_call → 工具调用
  if (obj.type === 'response_item' && obj.payload?.type === 'function_call') {
    state.currentTool = obj.payload.name || 'function_call'
    state.toolUseCount += 1
    state.isWorking = true
  }

  // response_item: function_call_output → 工具完成
  if (obj.type === 'response_item' && obj.payload?.type === 'function_call_output') {
    state.currentTool = null
  }

  // event_msg: user_message → 用户输入了新请求
  if (obj.type === 'event_msg' && obj.payload?.type === 'user_message') {
    state.isWorking = true
  }
}

// 判断 JSONL 文件是否是 Codex 格式（看文件路径或第一行）
function isCodexFormat(filePath: string): boolean {
  return filePath.includes('.codex')
}

/**
 * 从既有 jsonl 的尾部只提取「会话元信息」（模型名），
 * 刻意不碰任何 token 计数 —— 那些属于上一次会话，不应记到本 pane 头上。
 */
async function seedMetaFromTail(file:string, size:number):Promise<string|undefined> {
  try {
    const length=Math.min(64*1024,size)
    if (!length)return
    const fd=await open(file,'r')
    try {
      const buf=Buffer.alloc(length)
      const {bytesRead}=await fd.read(buf,0,length,size-length)
      for (const line of buf.subarray(0,bytesRead).toString('utf8').split('\n').reverse()) {
        if (!line)continue
        try {
          const obj=JSON.parse(line)
          const model=obj?.message?.model || obj?.model
          if (typeof model==='string' && model)return model
        } catch {}
      }
    } finally { await fd.close() }
  } catch {}
}

function recordSnapshot(monitor: PaneMonitor) {
  if (monitor.source === 'remote' ? monitor.state.remoteContext?.tokens == null : monitor.state.contextTokens <= 0) return
  const lastSnap = monitor.usageHistory[monitor.usageHistory.length - 1]
  const shouldRecord = !lastSnap ||
    lastSnap.contextTokens !== monitor.state.contextTokens ||
    lastSnap.outputTokens !== monitor.state.outputTokens
  if (!shouldRecord) return
  monitor.usageHistory.push({
    timestamp: Date.now(),
    contextTokens: monitor.state.contextTokens,
    outputTokens: monitor.state.outputTokens,
    cacheReadTokens: monitor.state.cacheReadTokens,
    costUsd: monitor.state.hookCostUsd || null,
    toolName: monitor.state.currentTool,
  })
  if (monitor.usageHistory.length > 200) {
    monitor.usageHistory = monitor.usageHistory.slice(-200)
  }
}

function newLocalMonitor(paneId:number,cwd:string):PaneMonitor {
  const monitor:PaneMonitor={
    paneId,cwd,jsonlPath:null,filePos:0,lastMtime:0,lastCheck:0,bindTime:Date.now(),
    state:emptyState(),countedRequestIds:new Set(),locked:false,usageHistory:[],source:'local',lastIngest:0,lastWorkIngest:0,
  }
  monitors.set(paneId,monitor)
  return monitor
}

function resetFile(monitor:PaneMonitor,file:string) {
  monitor.jsonlPath=file
  monitor.filePos=0
  monitor.fileIdentity=undefined
  monitor.lastMtime=0
  monitor.lastHookMtime=undefined
  monitor.decoder=undefined
  monitor.partialLine=undefined
  monitor.skippingLine=false
  monitor.backlog=false
  monitor.countedRequestIds.clear()
  return {...emptyState(),sessionId:(file.split(/[\\/]/).pop()||'').replace(/\.jsonl$/,''),jsonlPath:file}
}

function consumeChunk(monitor:PaneMonitor,buffer:Buffer,state:ClaudeState,codex:boolean) {
  const decoder=monitor.decoder??=new StringDecoder('utf8')
  const lines=decoder.write(buffer).split('\n')
  let rest=lines.pop()!
  if (!lines.length) {
    if (!monitor.skippingLine) {
      rest=(monitor.partialLine??'')+rest
      monitor.skippingLine=rest.length>MAX_LINE_LENGTH
      monitor.partialLine=monitor.skippingLine?'':rest
    }
    return
  }
  if (monitor.skippingLine)lines.shift()
  else lines[0]=(monitor.partialLine??'')+lines[0]
  monitor.skippingLine=false
  monitor.partialLine=rest
  // 只处理完整行。超大的单条记录跳到下一个换行，限制一次 JSON 解析的主线程成本。
  for (const line of lines) {
    if (!line || line.length>MAX_LINE_LENGTH)continue
    if (codex)processCodexLine(line,state)
    else processJsonlLine(line,state,monitor.countedRequestIds)
    monitor.locked=true
  }
}

function scheduleLocal(monitor:PaneMonitor) {
  // 没有可信 cwd 的本机窗格无法把全局历史归属到这个 PTY。
  if (monitor.source!=='local' || !monitor.cwd || monitor.reading || Date.now()-monitor.lastCheck<500)return
  monitor.reading=true
  monitor.lastCheck=Date.now()
  const live=()=>monitors.get(monitor.paneId)===monitor && !managedPanes.has(monitor.paneId)
  void readLocal(monitor,live).catch(()=>{}).finally(()=>{ monitor.reading=false })
}

async function readLocal(monitor:PaneMonitor,live:()=>boolean) {
  let state={...monitor.state}
  if (!monitor.locked && Date.now()>=(monitor.nextDiscovery??0)) {
    const candidate=await findSession(monitor,live)
    monitor.nextDiscovery=Date.now()+DISCOVERY_MS
    if (!live())return
    if (candidate && candidate!==monitor.jsonlPath) {
      const info=await stat(candidate)
      if (!live())return
      state=resetFile(monitor,candidate)
      if ((info.birthtimeMs||info.mtimeMs)<monitor.bindTime) {
        // 既有文件只继承尾部模型名，从当时的末尾接收本次新增的用量。
        monitor.filePos=info.size
        state.model=await seedMetaFromTail(candidate,info.size)??null
      }
    }
  }

  const file=monitor.jsonlPath
  if (!file || !live())return
  const info=await stat(file)
  if (!live())return
  const identity=info.dev+':'+info.ino
  if ((monitor.fileIdentity && monitor.fileIdentity!==identity) || info.size<monitor.filePos)state=resetFile(monitor,file)
  monitor.fileIdentity=identity
  const codex=isCodexFormat(file)
  const hook=codex?null:await readHookData(monitor,info.mtimeMs)
  if (!live())return
  if (info.mtimeMs===monitor.lastMtime && info.size===monitor.filePos && !hook &&
      state.sessionId===monitor.state.sessionId)return

  monitor.lastMtime=info.mtimeMs
  const limit=Math.min(info.size,monitor.filePos+READ_BUDGET_BYTES)
  if (monitor.filePos<limit) {
    try {
      const fd=await open(file,'r')
      try {
        const buf=Buffer.alloc(Math.min(READ_CHUNK_BYTES,limit-monitor.filePos))
        while (live() && monitor.filePos<limit) {
          const {bytesRead}=await fd.read(buf,0,Math.min(buf.length,limit-monitor.filePos),monitor.filePos)
          if (!bytesRead || !live())break
          consumeChunk(monitor,buf.subarray(0,bytesRead),state,codex)
          monitor.filePos+=bytesRead
        }
      } finally { await fd.close() }
    } catch {}
  }

  if (!codex)state.contextLimit=inferContextLimit(state.model,state.contextTokens,await readSettingsModel())
  if (!live())return
  if (hook && (!hook.session_id || hook.session_id===state.sessionId) && typeof hook.cwd==='string') {
    const hookCwd=hook.cwd.replace(/\\\\/g,'\\')
    if (hookCwd && normalizedCwd(hookCwd)===normalizedCwd(monitor.cwd)) {
      if (hook.context_window_size)state.hookContextWindowSize=hook.context_window_size
      if (hook.used_percentage!=null)state.hookUsedPercentage=hook.used_percentage
      if (hook.total_cost!=null)state.hookCostUsd=hook.total_cost
      if (hook.total_input_tokens!=null)state.contextTokens=hook.total_input_tokens
    }
  }

  monitor.backlog=monitor.filePos<info.size
  if (!isDeepStrictEqual(state,monitor.state)) {
    monitor.state=state
    recordSnapshot(monitor)
  }
}

export function setupClaudeMonitorIPC() {
  ipcMain.handle('claude:bind', (_event, paneId: number, cwd: string) => {
    if (managedPanes.has(paneId))return currentMonitor(paneId)?.state??null
    let m=monitors.get(paneId)
    if (m?.source==='remote' && Date.now()-m.lastIngest<REMOTE_BIND_GRACE_MS)return m.state
    if (!m || m.source==='remote' || (m.cwd!==cwd && !m.locked))m=newLocalMonitor(paneId,cwd)
    scheduleLocal(m)
    return m.state
  })

  ipcMain.handle('claude:unbind', (_event, paneId: number) => {
    monitors.delete(paneId)
  })

  // 查询 IPC 只读最近一次已完成的状态，磁盘工作由本机监控任务完成。
  ipcMain.handle('claude:state', (_event, paneId: number) => currentMonitor(paneId)?.state??null)

  ipcMain.handle('claude:rescan', (_event, paneId: number) => {
    const m=currentMonitor(paneId)
    if (!m || m.source==='remote')return m?.state??null
    const next=newLocalMonitor(paneId,m.cwd)
    discoveries.delete('claude:'+encodeCwd(m.cwd))
    discoveries.delete('codex')
    scheduleLocal(next)
    return next.state
  })

  // 获取用量历史（时序数据）
  ipcMain.handle('claude:usageHistory', (_event, paneId: number) => {
    const m = monitors.get(paneId)
    if (!m) return []
    return m.usageHistory
  })

  // 远端（SSH）会话：TerminalPane 从 OSC 777 收到的用量回传
  ipcMain.handle('claude:ingest', (_event, paneId: number, json: string) => {
    if (typeof paneId !== 'number') return
    const payload = parseRelayPayload(json)
    if (!payload) return
    const binding = managedPanes.get(paneId)
    if (binding || payload.connection) {
      const client = binding?.client
      if (!client || client.status.phase !== 'connected' || client.status.clientToken !== payload.connection ||
          client.target.claudeSessionId !== payload.sid) return
      payload.host = client.target.host
    }
    let m = monitors.get(paneId)
    if (!m || m.source !== 'remote' || m.state.sessionId !== payload.sid ||
        m.state.host !== payload.host || m.state.remoteControl?.connection !== payload.connection) {
      if (m?.source === 'remote' && m.state.host === payload.host && m.relayEvent && payload.ts < m.relayEvent.ts) return
      m = newRemoteMonitor(paneId,payload.cwd)
    }
    // 旧版事件精度为秒，同一秒可能有不同 hook；样本新旧另按远端采样时刻判断。
    if (!m.relayEvent || payload.ts > m.relayEvent.ts) m.relayEvent = {ts:payload.ts, frames:new Set()}
    const cursor = m.relayEvent
    const frame = JSON.stringify(payload)
    const freshEvent = payload.ts === cursor.ts && !cursor.frames.has(frame)
    const state={...m.state}
    if (!applyRelayPayload(state, payload, freshEvent)) return
    if (!isDeepStrictEqual(state,m.state))m.state=state
    observeWork(m)
    if (freshEvent) {
      if (cursor.frames.size >= 128) cursor.frames.delete(cursor.frames.values().next().value!)
      cursor.frames.add(frame)
    }
    m.lastIngest = Date.now()
    if (freshEvent && payload.kind !== 'status' && payload.kind !== 'stop') {
      m.lastWorkIngest = m.lastIngest
    }
    if (freshEvent && payload.kind!=='status' && payload.connection) publishStates({...snapshot,[paneId]:m.state},m.lastIngest)
    if (payload.ctx || payload.status_ctx) recordSnapshot(m)
  })

  // 悬浮球优先显示当前活跃 pane 的会话：主窗口在活跃 pane 变化时上报
  ipcMain.handle('claude:setActivePane', (_event, paneId: number) => {
    if (typeof paneId !== 'number') return
    activePaneId = paneId
    const ball = getFloatingBallWindow()
    if (ball && !ball.isDestroyed()) {
      try { ball.webContents.send('ball:activePane', paneId) } catch {}
    }
  })
  ipcMain.handle('claude:getActivePane', () => activePaneId)

  let prevAnyWorking=false
  const previous=new Map<number,{monitor:PaneMonitor;sessionId:string;working:boolean}>()
  let snapshot:Record<number,ClaudeState>={}
  const delivered=new WeakMap<Electron.WebContents,{snapshot:typeof snapshot;at:number}>()

  function observeWork(m:PaneMonitor) {
    const {sessionId,isWorking,currentTool,todos,activeSubagents}=m.state
    if (!sessionId || m.backlog)return
    const working=!!(isWorking || currentTool || (activeSubagents ?? 0) > 0)
    const prior=previous.get(m.paneId)
    if (prior?.monitor===m && prior.sessionId===sessionId && prior.working && !working) {
      const done=todos.filter(t=>t.status==='completed').length
      pushBallEvent({
        type:'done',paneId:m.paneId,agent:m.state.model||undefined,
        title:todos.length>0 && done===todos.length?'任务全部完成':'本轮执行结束',
        detail:todos.length>0?done+'/'+todos.length+' todos':undefined,
      })
    }
    previous.set(m.paneId,{monitor:m,sessionId,working})
  }
  subagentObserver=(m:PaneMonitor)=>{
    observeWork(m)
    publishStates({...snapshot,[m.paneId]:m.state},Date.now())
  }

  function publishStates(states:typeof snapshot,now:number){
    const keys=Object.keys(states).map(Number)
    if (keys.length!==Object.keys(snapshot).length || keys.some(id=>snapshot[id]!==states[id]))snapshot=states
    const ball=getFloatingBallWindow()
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed() || win.webContents.isDestroyed())continue
      const wc=win.webContents
      const url=wc.getURL().replace(/[?#].*$/,'').replace(/\/$/,'')
      const dev=process.env.ELECTRON_RENDERER_URL?.replace(/\/$/,'')
      if (win!==ball && !url.endsWith('/index.html') && (!dev || url!==dev))continue
      const sent=delivered.get(wc)
      // 首次无状态无需发送。解绑只发送一次空快照，低频快照供同一页面后来挂载的订阅者补收。
      if (!keys.length && (!sent || sent.snapshot===snapshot))continue
      if (sent?.snapshot===snapshot && now-sent.at<STATE_HEARTBEAT_MS)continue
      try {
        wc.send('claude:update',snapshot)
        delivered.set(wc,{snapshot,at:now})
      } catch {}
    }
  }

  const pollTimer=setInterval(()=>{
    const now=Date.now()
    const states:typeof snapshot={}
    let anyWorking=false
    for (const [id] of monitors) {
      const m=currentMonitor(id)
      if (!m)continue
      if (m.source==='remote' && now-m.lastIngest>REMOTE_STALE_MS) {
        monitors.delete(id)
        continue
      }
      scheduleLocal(m)
      states[id]=m.state
      observeWork(m)
      if (m.source==='local' && (m.state.isWorking || m.state.currentTool))anyWorking=true
    }
    for (const [id,prior] of previous) {
      if (monitors.get(id)!==prior.monitor)previous.delete(id)
    }
    for (const [key,entry] of discoveries) {
      if (now-entry.until>60_000)discoveries.delete(key)
    }
    if (anyWorking && !prevAnyWorking)clearPendingApprovals()
    prevAnyWorking=anyWorking

    publishStates(states,now)
  },1000)

  app.on('will-quit',()=>{
    clearInterval(pollTimer)
    monitors.clear()
    discoveries.clear()
  })
}
