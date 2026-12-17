import type { IBufferCell, Terminal } from '@xterm/xterm'
import type { ControlPhase, ControlView } from '../../shared/sessionControls'

export type SendNowKeyHint = 'ctrl+x ctrl+s' | 'ctrl+enter' | 'alt+enter' | 'ctrl+s'
export interface BackgroundTaskOverlay {
  kind: 'shell' | 'agent' | 'task'
  running: boolean
  title?: string
  runtime?: string
}
export interface LocalTerminalInput {
  phase: 'idle' | 'draft' | 'busy' | 'approval' | 'menu' | 'unknown'
  emptyPrompt: boolean
  nativeInput?: 'idle' | 'busy'
  queuedOnScreen: boolean
  draftText?: string
  draftLines?: number
  suggestionText?: string
  sendNowHint?: SendNowKeyHint
  slashCompletionOpen?: boolean
  backgroundOverlay?: BackgroundTaskOverlay
}

export interface TerminalPhaseReading { phase:ControlPhase; at:number }
export interface QueueIdleReceipt {
  connection:string; generation:string; exclusive:boolean; requestedAt:number; sampledAt:number; expiresAt:number
  nativeInput?:'idle'|'busy'; sendNow?:boolean
  localDirect?:boolean; sendNowHint?:SendNowKeyHint
}
export const queueIdleLifetime=2500

export function queueIdleFromRead(view:ControlView|undefined, connection:string, requestedAt:number, sampledAt:number):QueueIdleReceipt|undefined {
  if(!view?.generation || !connection)return
  const nativeInput=view.phase==='idle'?'idle':view.phase==='busy' && view.nativeInput==='busy'?'busy':undefined
  if(nativeInput)
    return {connection,generation:view.generation,exclusive:view.exclusive,requestedAt,sampledAt,expiresAt:sampledAt+queueIdleLifetime,
      nativeInput,...(nativeInput==='busy'?{sendNow:view.sendNow===true}:{})}
}

export function queueInputMatches(receipt:QueueIdleReceipt|undefined, phase:ControlPhase, allowBusy=false) {
  return receipt?.nativeInput==='busy'?allowBusy && phase==='busy':!!receipt && phase==='idle'
}

export function terminalPhase(native:TerminalPhaseReading|undefined, relay:TerminalPhaseReading|undefined,
  screen:TerminalPhaseReading|undefined):ControlPhase {
  // 中继的 Stop 和外层光标停靠时重画的空提示符都只能提示复查。
  let latest=native
  for(const reading of [relay,screen]){
    if(!reading || reading.phase==='idle' || reading.phase==='unknown')continue
    if(!latest || reading.at>latest.at || (reading.at===latest.at && latest.phase!=='approval'))
      latest=reading
  }
  return latest?.phase??'unknown'
}

export function usableQueueIdle(receipt:QueueIdleReceipt|undefined, after:number, now:number):receipt is QueueIdleReceipt {
  return !!receipt && receipt.requestedAt>after && receipt.requestedAt<=receipt.sampledAt &&
    receipt.sampledAt<=now && now<receipt.expiresAt
}

export interface SessionFooter {
  phase:'idle'|'draft'|'busy'|'approval'|'menu'
  model?:string
  percent?:number
  mode?:string
  effort?:string
}
export interface TerminalQuotaSample {
  fiveHourPct?:number
  sevenDayPct?:number
}
export interface ScreenMode { token:string; mode:string; at:number }

const modes:Record<string,string>={'auto':'auto','manual':'manual','accept edits':'acceptEdits','plan':'plan','bypass permissions':'bypassPermissions','don’t ask':'dontAsk',"don't ask":'dontAsk'}
const modeText="(auto|manual|accept edits|plan|bypass permissions|don[’']t ask)(?: mode)? on\\b"
const modeMarker='[⏵⏸⏩▶►]+\\s*'
const footerMode=new RegExp('^'+modeMarker+modeText,'i')
const shortcutHint=/(?:^|·\s*|\s{2,})\? for shortcuts(?:$|\s*·)/i

function suggestionStyle(cell:IBufferCell):string {
  return [cell.getFgColorMode(),cell.getFgColor(),cell.getBgColorMode(),cell.getBgColor(),
    cell.isBold(),cell.isItalic(),cell.isUnderline(),cell.isBlink(),cell.isStrikethrough(),cell.isOverline()].join(',')
}

/**
 * 判断单元格是否属于 Claude Code 淡色/灰阶联想建议：
 * 兼容 SGR 2（dim）、SGR 90（palette 8）、256 色灰阶（238..252）以及浅色/深色主题下的灰阶 RGB，
 * 绝不把默认前景色或普通彩色用户输入误判为建议。
 */
function isMutedSuggestionCell(cell: IBufferCell): boolean {
  if (cell.isInvisible() || cell.isBold() || cell.isUnderline()) return false
  if (cell.isDim()) return true
  if (cell.isFgPalette()) {
    const p = cell.getFgColor()
    return p === 8 || (p >= 238 && p <= 252)
  }
  if (cell.isFgRGB()) {
    const rgb = cell.getFgColor()
    const r = (rgb >> 16) & 255
    const g = (rgb >> 8) & 255
    const b = rgb & 255
    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    return max - min <= 24 && min >= 72 && max <= 212
  }
  return false
}

function readMutedSuggestionRow(
  line: ReturnType<Terminal['buffer']['active']['getLine']>,
  startCol: number,
  expected: string,
  cols: number,
  allowLeadingInverse: boolean,
  sharedStyle: { value?: string },
): boolean {
  if (!line) return false
  let text = ''
  let mutedChars = 0
  let leadingInverseUsed = false
  for (let col = startCol; col < cols && text.length < expected.length;) {
    const cell = line.getCell(col)
    if (!cell || !cell.getWidth() || cell.isInvisible()) return false
    const ch = cell.getChars() || ' '
    const isWhitespace = /^\s+$/.test(ch)
    if (isWhitespace) {
      // 建议文本内部的空格单元在部分终端重绘时可能保持默认属性，不因此打断淡色/灰阶判定。
      if (cell.isInverse()) {
        if (!allowLeadingInverse || col !== startCol) return false
        leadingInverseUsed = true
      }
      text += ch
      col += cell.getWidth()
      continue
    }
    if (cell.isInverse()) {
      // Claude Code Ink 输入框可能用反色方块光标覆盖联想建议的第一个字符。
      if (!allowLeadingInverse || col !== startCol || expected.trim().length <= 1) return false
      leadingInverseUsed = true
      text += ch
      col += cell.getWidth()
      continue
    }
    if (!isMutedSuggestionCell(cell)) return false
    const attributes = suggestionStyle(cell)
    if (sharedStyle.value !== undefined && sharedStyle.value !== attributes) return false
    sharedStyle.value = attributes
    mutedChars++
    text += ch
    col += cell.getWidth()
  }
  if (text !== expected) return false
  if (mutedChars === 0 && !leadingInverseUsed) return false
  return mutedChars > 0
}

export function outputDrewMode(output:string, mode:string, hasLiveFooter:boolean):boolean {
  // 去掉样式。光标移动等控制序列保留为分隔，避免拼出并未连续绘制的模式文字。
  const text=output.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g,'\n')
    .replace(/\x1b\[[0-?]*[ -/]*([@-~])/g,(_,command)=>command==='m'?'':'\n')
  // 新连接初次识别要求原生标记。同一底栏的后续重画可能只更新模式文字。
  const pattern=new RegExp((hasLiveFooter?'\\b':modeMarker)+modeText,'gi')
  for(const match of text.matchAll(pattern))if(modes[match[1].toLowerCase()]===mode)return true
  return false
}

const titledBorder=/^─{5,} ([^\x00-\x1f\x7f]+) ─$/
const combiningMark=/\p{Mark}/u
function isWideCodePoint(cp:number):boolean {
  return cp>=0x1100 && (
    cp<=0x115f || cp===0x2329 || cp===0x232a ||
    (cp>=0x2e80 && cp<=0x303e) || (cp>=0x3040 && cp<=0xa4cf) ||
    (cp>=0xa960 && cp<=0xa97c) || (cp>=0xac00 && cp<=0xd7a3) ||
    (cp>=0xf900 && cp<=0xfaff) || (cp>=0xfe10 && cp<=0xfe19) ||
    (cp>=0xfe30 && cp<=0xfe6f) || (cp>=0xff00 && cp<=0xff60) ||
    (cp>=0xffe0 && cp<=0xffe6) || (cp>=0x1f300 && cp<=0x1fbff) ||
    (cp>=0x20000 && cp<=0x3fffd)
  )
}
export function terminalTextWidth(text:string):number {
  let width=0
  for(const ch of text){
    if(combiningMark.test(ch))continue
    width+=isWideCodePoint(ch.codePointAt(0)!) ? 2 : 1
  }
  return width
}
export function isPromptFrame(top:string,bottom:string,cols:number):boolean {
  if(!/^─{5,}$/.test(bottom))return false
  if(/^─{5,}$/.test(top))return true
  const match=titledBorder.exec(top)
  if(!match)return false
  const label=match[1].trim()
  if(!label || label.includes('─') || label.length>120)return false
  // 具名会话上边框（如 --name=test / --name=会话 3 / /rename）必须与纯横线下边框同宽。
  return bottom.length===cols && terminalTextWidth(top)===cols
}

const nativeStatusRow = /^(?:((?:opus|sonnet|haiku|fable)-\d+(?:-\d+)+(?:\[1m\])?)(?: · ctx (100|[1-9]?\d)%)?|ctx (100|[1-9]?\d)%)(?: · \$\d+\.\d{2})?(?: · 5h (?:100|[1-9]?\d)%)?$/i

function promptFrameReader(term: Pick<Terminal,'buffer'|'rows'|'cols'>) {
  const buf = term.buffer.active
  let cols = term.cols
  const row = (y:number, end=cols) =>
    buf.getLine(buf.baseY+y)?.translateToString(true,0,end).trimEnd() ?? ''

  function match(top:number,bottom:number):boolean {
    const upper = row(top), lower = row(bottom)
    const width = /^─{5,}/.exec(lower)?.[0].length
    // tmux 可以比本地 xterm 窄。只有上下边框同宽、且框内有原生底栏作证时，
    // 才按窗格的单元格列数裁切，避免右侧旧画面混入输入和状态。
    if (width && width < term.cols) {
      const paneTop = row(top,width)
      const sameWidth = terminalTextWidth(paneTop) === width && !(paneTop === '─'.repeat(width) && upper[width] === '─')
      if (sameWidth && isPromptFrame(paneTop,lower.slice(0,width),width)) {
        for (let y=bottom+1; y<Math.min(term.rows,bottom+12); y++) {
          const footer = row(y,width).trim()
          if (shortcutHint.test(footer) || footerMode.test(footer) || nativeStatusRow.test(footer)) {
            cols = width
            return true
          }
        }
      }
    }
    return isPromptFrame(upper,lower,term.cols)
  }
  return {row,match}
}

// CLI 等待子智能体时这一行可能没有省略号，粘贴后也可能不再显示 Esc 提示。
function waitingAgentsAbove(row:(y:number)=>string,top:number){
  for(let i=top-1;i>=Math.max(0,top-3);i--){
    const line=row(i).trim()
    if(!line)continue
    const match=/^[✻✽✢✶✳∗·∴*]\s+Waiting for ([1-9]\d*) background agents? to finish(?:…|\.\.\.)?$/i.exec(line)
    return match?Number(match[1]):0
  }
  return 0
}

// tmux 重画时，外层终端光标可能停在状态栏最右列。只采纳同屏输入框下的原生状态栏。
export function sessionFooter(term:Pick<Terminal,'buffer'|'rows'|'cols'>):SessionFooter|undefined {
  const buf=term.buffer.active
  const {row,match}=promptFrameReader(term)
  const framed=(n:number)=>{
    if(n<=0 || n+1>=term.rows || !row(n).startsWith('❯'))return false
    return match(n-1,n+1)
  }
  let y=buf.cursorY
  const parked=!framed(y)
  if(parked){
    if(buf.cursorX!==term.cols-1)return
    const first=Math.max(1,y-8)
    y-=2
    while(y>=first && !framed(y))y--
    if(y<first)return
  }
  const prompt=row(y)
  const suggestion=/^❯[ \u00a0](.+)$/u.exec(prompt)?.[1]
  let dimSuggestion=false
  if(suggestion && (parked || buf.cursorX===2)){
    const line=buf.getLine(buf.baseY+y)
    // 注意：tmux 画满整行上边框（列数 === term.cols）后紧接 ❯ 时会令 line.isWrapped 为 true，
    // 不可因上边框自动换行而误判淡色/灰阶建议为真实草稿。
    dimSuggestion=readMutedSuggestionRow(line,2,suggestion,term.cols,true,{})
  }
  const result:SessionFooter={phase:prompt==='❯' && (parked || buf.cursorX===2)?'idle':'draft'}
  let interrupt=false, approval=false, menu=false, shortcuts=false
  const seenModes=new Set<string>()
  let statusRows=0
  let prevNonEmpty=''
  for(let i=y+2;i<Math.min(term.rows,y+12);i++){
    const text=row(i).replace(/\s{2,}Not logged in · run \/login\s*$/,'').trim()
    if(shortcutHint.test(text))shortcuts=true
    if(parseSendNowKeyHint(text)||/(?:^|·\s*|\s{2,})(?:esc to interrupt|esc to cancel[^·]*running)(?:$|\s*·)/i.test(text))interrupt=true
    if(/(?:^|·\s*|\s{2,})(?:esc to deny|tab to amend)(?:$|\s*·)|^(?:do you want to proceed|allow this tool)\b/i.test(text))approval=true
    if(/(?:^|·\s*|\s{2,})esc to (?:cancel|close)(?:$|\s*·)/i.test(text))menu=true
    else if(prevNonEmpty && text && /(?:^|·\s*|\s{2,})esc to (?:cancel|close)(?:$|\s*·)/i.test(`${prevNonEmpty} ${text}`))menu=true
    if(text)prevNonEmpty=text
    const mode=footerMode.exec(text)
    if(mode)seenModes.add(modes[mode[1].toLowerCase()])
    const effort=/\b(low|medium|high|xhigh|max) · \/effort$/.exec(text)
    if(effort)result.effort=effort[1]
    const match=nativeStatusRow.exec(text)
    if (!match) continue
    statusRows++
    if(match[1])result.model='claude-'+match[1]
    const pct=match[2]??match[3]
    if(pct!==undefined)result.percent=Number(pct)
  }
  if(!result.effort && y>=2){
    const aboveEffort=/(?:^|\s|[○◔◐◕●◈◇])\s*(low|medium|high|xhigh|max) · \/effort(?:\s*$|\s+·\s+)/.exec(row(y-2))
    if(aboveEffort)result.effort=aboveEffort[1]
  }
  if(approval)result.phase='approval'
  else if(menu)result.phase='menu'
  else if(interrupt||waitingAgentsAbove(row,y-1))result.phase='busy'
  else if(dimSuggestion && (shortcuts || seenModes.size===1 || statusRows===1))result.phase='idle'
  if(seenModes.size===1)result.mode=seenModes.values().next().value
  if(statusRows>1){delete result.model;delete result.percent}
  if(titledBorder.test(row(y-1)) && result.phase==='idle' &&
    !shortcuts && statusRows!==1 && !result.mode && !result.effort)return
  if(parked && result.phase!=='approval' && result.phase!=='busy' && result.phase!=='menu' &&
    statusRows!==1 && !result.mode && !result.effort)return
  return result
}

const footerFiveHourPattern=/(?:^|·\s*|\s{2,})5h[:\s]+(100|[1-9]?\d)%(?:$|\s*·|\s{2,}|\s*\()/i
const footerSevenDayPattern=/(?:^|·\s*|\s{2,})(?:7d|week)[:\s]+(100|[1-9]?\d)%(?:$|\s*·|\s{2,}|\s*\()/i

/** 从已验证的 Claude 提示框底栏提取终端显示的 5h / 7d 额度百分比，用作未安装中继时的即时镜像来源。 */
export function readTerminalQuota(term:Pick<Terminal,'buffer'|'rows'|'cols'>):TerminalQuotaSample|undefined {
  const buf=term.buffer.active
  const {row,match}=promptFrameReader(term)
  const framed=(n:number)=>{
    if(n<=0 || n+1>=term.rows || !row(n).startsWith('❯'))return false
    return match(n-1,n+1)
  }
  let y=buf.cursorY
  if(!framed(y)){
    if(buf.cursorX!==term.cols-1)return
    const first=Math.max(1,y-8)
    y-=2
    while(y>=first && !framed(y))y--
    if(y<first)return
  }
  let fiveHourPct:number|undefined
  let sevenDayPct:number|undefined
  let fiveHourHits=0
  let sevenDayHits=0
  for(let i=y+2;i<Math.min(term.rows,y+12);i++){
    const text=row(i).replace(/\s{2,}Not logged in · run \/login\s*$/,'').trim()
    if(!text)continue
    const fh=footerFiveHourPattern.exec(text)
    if(fh){
      fiveHourHits++
      fiveHourPct=Number(fh[1])
    }
    const sd=footerSevenDayPattern.exec(text)
    if(sd){
      sevenDayHits++
      sevenDayPct=Number(sd[1])
    }
  }
  if(fiveHourHits>1)fiveHourPct=undefined
  if(sevenDayHits>1)sevenDayPct=undefined
  if(fiveHourPct===undefined && sevenDayPct===undefined)return
  return {
    ...(fiveHourPct!==undefined?{fiveHourPct}:{}),
    ...(sevenDayPct!==undefined?{sevenDayPct}:{}),
  }
}

const sendNowHintPattern = /(ctrl\+x\s+ctrl\+s|ctrl\+(?:enter|⏎)|(?:alt|meta|opt|option)\+(?:enter|⏎)|ctrl\+s)\s+to\s+(?:send\s+now|steer)\b/i
const queuedScreenPattern = /^\s*(?:Queued\b|Press up to (?:edit|select)\b)|\bto edit the selected message\b/i
const vimModalPattern = /^\s*--\s*(?:NORMAL|VISUAL(?: LINE)?)\s*--\s*$/i

export function parseSendNowKeyHint(line: string): SendNowKeyHint | undefined {
  const match = sendNowHintPattern.exec(line)
  if (!match) return
  const hint = match[1].toLowerCase().replace(/\s+/g, ' ')
  if (hint === 'ctrl+x ctrl+s') return 'ctrl+x ctrl+s'
  if (hint === 'ctrl+enter' || hint === 'ctrl+⏎') return 'ctrl+enter'
  if (hint.startsWith('alt+') || hint.startsWith('meta+') || hint.startsWith('opt+') || hint.startsWith('option+')) return 'alt+enter'
  if (hint === 'ctrl+s') return 'ctrl+s'
}

export function steerSequenceForHint(hint: SendNowKeyHint | undefined, extendedKeys: boolean): string {
  if (hint === 'ctrl+enter') return extendedKeys ? '\x1b[13;5u' : '\x18\x13'
  if (hint === 'alt+enter') return '\x1b\r'
  if (hint === 'ctrl+s') return '\x13'
  return '\x18\x13'
}

/**
 * 0ms 本地无头 xterm 实时语义检查器：
 * 同构远端 analyze_screen 的核心安全判定（空框/淡色建议/忙碌/队列/审批/菜单/草稿正文/实时插队键），
 * 用于支持 0 RTT 本地直通 PTY 发送与插队，以及终端↔会话双向草稿接管。
 */
export function readTerminalInputState(term: Pick<Terminal, 'buffer' | 'rows' | 'cols'>): LocalTerminalInput {
  const buf = term.buffer.active
  const {row,match} = promptFrameReader(term)

  // 从光标所在行向上查找最近的提示框（支持单行和多行草稿）
  let anchorY = buf.cursorY
  let top = -1
  let bottom = -1
  let parked = false

  const findBoxContaining = (y: number): [number, number] | undefined => {
    for (let t = y - 1; t >= Math.max(0, y - 12); t--) {
      if (!row(t).startsWith('─────')) continue
      if (t + 1 >= term.rows || !row(t + 1).startsWith('❯')) continue
      for (let b = t + 2; b < Math.min(term.rows, t + 16); b++) {
        if (!row(b).startsWith('─────')) continue
        if (b <= y) break
        if (match(t,b)) {
          return [t, b]
        }
      }
      break
    }
  }

  let box = findBoxContaining(anchorY)
  if (!box) {
    // Ink 隐藏硬件光标时，外层终端光标可能停在底栏任意列（不仅是 cols - 1），先从视口底部向上查找，再从光标上方兜底（兼容清屏后顶部渲染）。
    const startScan = buf.cursorX === term.cols - 1 ? anchorY - 2 : term.rows - 1
    for (let y = startScan; y >= Math.max(1, startScan - 14); y--) {
      box = findBoxContaining(y)
      if (box) {
        parked = true
        anchorY = y
        break
      }
    }
    if (!box && anchorY > 1 && anchorY < startScan - 12) {
      for (let y = anchorY - 1; y >= Math.max(1, anchorY - 14); y--) {
        box = findBoxContaining(y)
        if (box) {
          parked = true
          anchorY = y
          break
        }
      }
    }
  }

  if (!box) {
    // 未找到标准提示框时，扫描底部视口先识别后台任务/shell 详情浮层，避免误判为交互式 AskUserQuestion 菜单
    const panelLines: string[] = []
    for (let i = Math.max(0, term.rows - 28); i < term.rows; i++) panelLines.push(row(i))
    const tail = panelLines.slice(-8)
    const overlay = parseBackgroundTaskOverlay(panelLines)
    if (overlay) {
      return {
        phase: 'unknown',
        emptyPrompt: false,
        queuedOnScreen: tail.some(l => queuedScreenPattern.test(l)),
        backgroundOverlay: overlay,
      }
    }
    const hasApproval = tail.some(l => /(?:^|·\s*|\s{2,})(?:esc to deny|tab to amend)(?:$|\s*·)|^\s*(?:do you want to proceed|allow this tool)\b/i.test(l))
    const hasMenu = tail.some(l => /(?:^|·\s*|\s{2,})esc to (?:cancel|close)(?:$|\s*·)|\b(?:Esc to |Enter to )/i.test(l))
    return {
      phase: hasApproval ? 'approval' : hasMenu ? 'menu' : 'unknown',
      emptyPrompt: false,
      queuedOnScreen: tail.some(l => queuedScreenPattern.test(l)),
    }
  }

  ;[top, bottom] = box
  const singleLine = bottom === top + 2
  const promptY = top + 1
  const prompt = row(promptY)
  // 检查提示框内的文本是否全部为 Claude Code 的淡色/灰阶联想建议（SGR 2 或灰阶前景色），
  // 兼容上边框满宽自动换行、多行折行建议、段内空格、首字反色光标以及隐藏光标停靠在底栏。
  let dimSuggestion = false
  let suggestionText: string | undefined
  const canHaveSuggestion = parked || (buf.cursorY === promptY && buf.cursorX === 2)
  if (canHaveSuggestion && (prompt !== '❯' || !singleLine)) {
    const sharedStyle: { value?: string } = {}
    let allDim = true
    const parts: string[] = []
    for (let y = top + 1; y < bottom; y++) {
      const rawRow = row(y)
      const line = buf.getLine(buf.baseY + y)
      if (!line) { allDim = false; break }
      let startCol = 0
      let expected = rawRow
      if (y === top + 1) {
        const m = /^❯[ \u00a0](.+)$/u.exec(rawRow)
        if (!m) { allDim = false; break }
        startCol = 2
        expected = m[1]
      } else {
        const leadingSpaces = /^ {2}/.test(rawRow) && !line.getCell(0)?.isDim() ? 2 : 0
        startCol = leadingSpaces
        expected = rawRow.slice(leadingSpaces)
      }
      if (!readMutedSuggestionRow(line, startCol, expected, term.cols, y === top + 1, sharedStyle)) {
        allDim = false
        break
      }
      parts.push(expected)
    }
    const joinedSuggestion = parts.join('').trim()
    if (allDim && joinedSuggestion) {
      dimSuggestion = true
      suggestionText = joinedSuggestion
    }
  }

  let interrupt = false
  let approval = false
  let menu = false
  let vimMode = false
  let shortcuts = false
  let queuedOnScreen = false
  let sendNowHint: SendNowKeyHint | undefined
  const seenModes = new Set<string>()
  let statusRows = 0

  for (let i = Math.max(0, top - 10); i < top; i++) {
    const line = row(i)
    if (queuedScreenPattern.test(line)) queuedOnScreen = true
  }
  let prevFooterText = ''
  for (let i = bottom + 1; i < Math.min(term.rows, bottom + 12); i++) {
    const raw = row(i)
    const text = raw.replace(/\s{2,}Not logged in · run \/login\s*$/, '').trim()
    if (shortcutHint.test(text)) shortcuts = true
    if (/(?:^|·\s*|\s{2,})esc to interrupt(?:$|\s*·)/i.test(text)) interrupt = true
    if (/(?:^|·\s*|\s{2,})(?:esc to deny|tab to amend)(?:$|\s*·)|^(?:do you want to proceed|allow this tool)\b/i.test(text)) approval = true
    if (/(?:^|·\s*|\s{2,})esc to (?:cancel|close)(?:$|\s*·)/i.test(text)) menu = true
    else if (prevFooterText && text && /(?:^|·\s*|\s{2,})esc to (?:cancel|close)(?:$|\s*·)/i.test(`${prevFooterText} ${text}`)) menu = true
    if (text) prevFooterText = text
    if (vimModalPattern.test(raw)) vimMode = true
    if (queuedScreenPattern.test(raw)) queuedOnScreen = true
    if (!sendNowHint) sendNowHint = parseSendNowKeyHint(raw)
    const mode = footerMode.exec(text)
    if (mode) seenModes.add(modes[mode[1].toLowerCase()])
    const match = nativeStatusRow.exec(text)
    if (match) statusRows++
  }

  const namedTop = titledBorder.test(row(top))
  const hasFooterEvidence = shortcuts || seenModes.size === 1 || statusRows === 1
  const cursorAtEmptyPrompt = !parked && buf.cursorY === promptY && buf.cursorX === 2
  const emptyPrompt = !vimMode && !approval && !menu && (dimSuggestion || (singleLine && prompt === '❯' && (parked || cursorAtEmptyPrompt)))
  let phase: LocalTerminalInput['phase']
  if (approval) phase = 'approval'
  else if (menu) phase = 'menu'
  else if (interrupt || sendNowHint || waitingAgentsAbove(row,top)) phase = 'busy'
  else if (emptyPrompt && ((!dimSuggestion && !namedTop) || hasFooterEvidence)) phase = 'idle'
  else if (namedTop && emptyPrompt && !hasFooterEvidence) phase = 'unknown'
  else phase = 'draft'

  let nativeInput: 'idle' | 'busy' | undefined
  if (phase === 'idle' && emptyPrompt && cursorAtEmptyPrompt && !approval && !menu) {
    nativeInput = 'idle'
  } else if (
    phase === 'busy' &&
    emptyPrompt &&
    cursorAtEmptyPrompt &&
    /^─{5,}$/.test(row(top).trim()) &&
    !approval &&
    !menu &&
    !vimMode
  ) {
    nativeInput = 'busy'
  }

  let draftText: string | undefined
  let draftLines: number | undefined
  if (!emptyPrompt && !approval && !menu) {
    const collected: string[] = []
    for (let i = top + 1; i < bottom; i++) {
      const line = row(i).replace(/\u00a0/g, ' ')
      if (i === top + 1) collected.push(line.replace(/^❯ ?/, ''))
      else collected.push(line.startsWith('  ') ? line.slice(2) : line)
    }
    while (collected.length > 0 && !collected[collected.length - 1].trim()) collected.pop()
    const joined = collected.join('\n').trim()
    if (joined) {
      draftText = joined
      draftLines = bottom - top - 1
    }
  }

  let slashCompletionOpen = false
  if (draftText && /^\/[^\s]*$/.test(draftText)) {
    for (let i = bottom + 1; i < Math.min(term.rows, bottom + 10); i++) {
      if (/^\s*(?:[❯›▸]\s*)?\/[a-z][a-z0-9:_-]*(?:\s{2,}|\s+\S)/i.test(row(i))) {
        slashCompletionOpen = true
        break
      }
    }
  }

  return {
    phase,
    emptyPrompt: phase === 'unknown' ? false : emptyPrompt,
    ...(nativeInput ? { nativeInput } : {}),
    queuedOnScreen,
    ...(draftText ? { draftText, draftLines } : {}),
    ...(suggestionText && phase !== 'unknown' && !approval && !menu ? { suggestionText } : {}),
    ...(sendNowHint ? { sendNowHint } : {}),
    ...(slashCompletionOpen ? { slashCompletionOpen: true } : {}),
  }
}

export interface TerminalRuntimeState {
  phase: 'idle' | 'draft' | 'busy' | 'approval' | 'menu' | 'unknown'
  screenBusy: boolean
  backgroundRunning: boolean
  backgroundAgentCount?: number
  backgroundTaskCount?: number
  waitingAgentCount?: number
  backgroundShellCount?: number
  backgroundShellLabel?: string
  backgroundOverlay?: BackgroundTaskOverlay
  statusText?: string
}

export function backgroundWorkLabel(agents:number,shells:number,runtime?:TerminalRuntimeState){
  const parts=[]
  if(agents>0)parts.push(`${agents} 个子智能体`)
  if(shells>0)parts.push(`${shells} 个后台终端`)
  if(parts.length)return parts.join('、')+'运行中'
  if(runtime?.backgroundRunning)return runtime.backgroundTaskCount?`${runtime.backgroundTaskCount} 个后台任务运行中`:'后台任务运行中'
}

const bgOverlayHintPattern = /(?:←\s*to go back|x\s+to\s+(?:stop|kill)|enter\/space\s+to\s+close|↑\/↓\s*to\s+select.*(?:x\s+to\s+(?:stop|kill)|enter\s+to\s+view))/i
const bgShellRunningPattern = /\b(\d+)\s+(?:(?:background|local)\s+)?(?:shells?|bashes?)\s+(?:still\s+)?running\b|\b(\d+)\s+background\s+(?:shells?|commands?)\b|(?:^|[·,]\s*|\s{2,})(\d+)\s+(?:(?:background|local)\s+)?(?:shells?|bashes?)\s*(?:·|,)?\s*↓\s*to\s+(?:view|manage)\b/i
const footerBgShellPattern = /(?:^|[·,]\s*|\s{2,})(\d+)\s+(?:(?:background|local)\s+)?(?:shells?|bashes?)(?:\s+(?:still\s+)?running)?(?=\s*(?:$|·|,|↓|\(|to\s+(?:view|manage)))/i
const manageTasksHint = /↓\s*to\s+(?:view|manage)\b/i

function parseBackgroundTaskOverlay(lines: string[]): BackgroundTaskOverlay | undefined {
  const nonEmpty = lines.map(l => l.trim()).filter(Boolean)
  if (nonEmpty.length < 2) return undefined
  const tail = nonEmpty.slice(-6)
  const hasOverlayFooter = tail.some(l => bgOverlayHintPattern.test(l))
  const statusLine = nonEmpty.find(l => /^Status:\s*(running|pending|queued|completed|failed|stopped|killed|done)\b/i.test(l))
  const hasDetailMeta = Boolean(statusLine) && nonEmpty.some(l => /^(?:Runtime|Command|Output):/i.test(l))
  const hasTaskListHeader = nonEmpty.some(l => /^Background tasks?\b/i.test(l))
  if (!hasOverlayFooter && !hasDetailMeta) return undefined
  if (!hasDetailMeta && !hasTaskListHeader && !nonEmpty.some(l => /^(?:shell|local_bash|bash|local_agent|agent)$/i.test(l))) {
    return undefined
  }
  const statusMatch = statusLine ? /^Status:\s*([a-z]+)/i.exec(statusLine) : null
  const statusVal = statusMatch?.[1]?.toLowerCase()
  const running = statusVal
    ? (statusVal === 'running' || statusVal === 'pending' || statusVal === 'queued')
    : nonEmpty.some(l => /\b(?:running|still running)\b/i.test(l) || /\bx\s+to\s+(?:stop|kill)\b/i.test(l))
  const isShell = nonEmpty.some(l => /^(?:shell|local_bash|bash)$/i.test(l) || /^Command:/i.test(l))
  const isAgent = !isShell && nonEmpty.some(l => /^(?:local_agent|agent)$/i.test(l))
  const kind: BackgroundTaskOverlay['kind'] = isShell ? 'shell' : isAgent ? 'agent' : 'task'
  let title: string | undefined
  const kindIdx = nonEmpty.findIndex(l => /^(?:shell|local_bash|bash|local_agent|agent)$/i.test(l))
  if (kindIdx > 0) {
    const candidate = nonEmpty[kindIdx - 1]
    if (candidate && !/^─{4,}$/.test(candidate) && !/^[✻✽✢✶✳∗·●]/.test(candidate)) {
      title = candidate.slice(0, 120)
    }
  }
  const runtimeMatch = nonEmpty.map(l => /^Runtime:\s*(.+)$/i.exec(l)).find(Boolean)
  return {
    kind,
    running,
    ...(title ? { title } : {}),
    ...(runtimeMatch?.[1]?.trim() ? { runtime: runtimeMatch[1].trim() } : {}),
  }
}

function extractBackgroundShellCount(text: string, inFooter = false): number {
  const m = bgShellRunningPattern.exec(text) ?? (inFooter ? footerBgShellPattern.exec(text) : null)
  if (!m) return 0
  const n = Number(m[1] ?? m[2] ?? m[3] ?? 0)
  return Number.isFinite(n) && n > 0 ? n : 0
}

const runtimeSpinnerPattern = /^[✻✽✢✶✳∗·∴]\s+\S.*(?:…|\.\.\.)(?:\s|$)/u
const runtimeSpinnerDetailPattern = /^\s+⎿\s+\S/u
const runtimeStickyNoticePattern = /^\s*(?:[✘✗✖⚠]\s*(?:auto-update\b|update\b|failed\b|error\b)|new task\?\s*\/clear\b|\d+%\s+until\s+auto-compact\b|.*until\s+auto-compact\b|context\s+(?:left|low)\b|auto-compact(?:ing)?\b|compacting\s+conversation\b|auto-updat(?:e|ing)\b|update (?:available|installed)\b|press (?:ctrl-c|esc) again\b|\d+\s+(?:local\s+)?agents?\b|\d+\s+(?:(?:background|local)\s+)?(?:tasks?|agents?|shells?|bashes?|commands?)(?:\s+(?:still\s+)?running)?\b|running\s+\d+\s+(?:local\s+)?(?:agents?|shells?)\b|.*↓\s*to\s+(?:view|manage)\b)/iu
const runtimeCounts = /(?:^|[·,(]\s*|\s{2,})(?:running\s+|waiting for\s+)?([1-9]\d{0,3})\s+(?:(?:local|background)\s+)?((?:sub)?agents?|tasks?|shells?|bash(?:es)?|commands?)(?:\s+(?:still\s+)?running)?(?=\s*(?:$|[·,↓()]|to (?:view|manage|finish)\b))/gi
const runtimeDone = /^\s*[✻✽✢✶✳∗·∴*]\s+.*(?:·\s*done\s+\d|·\s*\d+ .+ still running\b)/iu

/**
 * 终端实时权威状态采样器：
 * 直接基于 xterm 底部缓冲（不依赖当前是否停留在会话模式，也不依赖 .jsonl 轮询延迟），
 * 判定终端当前真实处于「工作中 / 后台子代理或后台终端运行 / 待审批 / 待选择 / 已空闲」，
 * 用于第一时间驱动 macOS 灵动岛（Boring Notch）与侧栏动效，避免终端已结束但灵动岛仍卡在“工作中”。
 */
export function readTerminalRuntimeState(
  term: Pick<Terminal, 'buffer' | 'rows' | 'cols'>,
  footer?: SessionFooter,
  inputState?: LocalTerminalInput,
): TerminalRuntimeState {
  const f = footer ?? sessionFooter(term)
  const inp = inputState ?? readTerminalInputState(term)
  const buf = term.buffer.active
  const { row, match } = promptFrameReader(term)

  // 定位输入提示框边界（从 baseY 读取，即使处于后台标签页也能准确采样）
  let top = -1
  let bottom = -1
  for (let y = term.rows - 1; y >= 1; y--) {
    if (!row(y).startsWith('❯')) continue
    if (!row(y - 1).startsWith('─────')) continue
    for (let b = y + 1; b < Math.min(term.rows, y + 16); b++) {
      if (row(b).startsWith('─────') && match(y - 1, b)) {
        top = y - 1
        bottom = b
        break
      }
    }
    if (top >= 0) break
  }

  let backgroundRunning = false
  let backgroundAgentCount = inp.backgroundOverlay?.kind==='agent' && inp.backgroundOverlay.running ? 1 : 0
  let backgroundTaskCount = 0
  let backgroundShellCount = 0
  let backgroundShellLabel: string | undefined
  let statusText: string | undefined
  // 子智能体启动的命令可能只在子会话落盘。终端读数仅作用于当前画面，不补造历史任务。
  const observeBackground=(text:string)=>{
    for(const [,n,kind] of text.trim().matchAll(runtimeCounts)){
      if(/agent/i.test(kind))backgroundAgentCount=Math.max(backgroundAgentCount,Number(n))
      else if(/task/i.test(kind))backgroundTaskCount=Math.max(backgroundTaskCount,Number(n))
      else backgroundShellCount=Math.max(backgroundShellCount,Number(n))
    }
    const running=/\besc to cancel\s*·?\s*([1-9]\d*)\s+running\b/i.exec(text)
    if(running)backgroundTaskCount=Math.max(backgroundTaskCount,Number(running[1]))
    if(/\b(?:stop background (?:agents?|tasks?)|background (?:agents?|tasks?) running)\b/i.test(text))backgroundRunning=true
  }

  if (inp.backgroundOverlay) {
    if (inp.backgroundOverlay.running) backgroundRunning = true
    if (inp.backgroundOverlay.kind === 'shell' && inp.backgroundOverlay.running) {
      backgroundShellCount = Math.max(backgroundShellCount, 1)
      backgroundShellLabel = inp.backgroundOverlay.title
    }
    if (inp.backgroundOverlay.running || inp.backgroundOverlay.kind === 'task') {
      for (let i = Math.max(0, term.rows - 28); i < term.rows; i++) {
        const text = row(i)
        const shells = extractBackgroundShellCount(text)
        if (shells > 0) {
          backgroundRunning = true
          backgroundShellCount = Math.max(backgroundShellCount, shells)
        }
      }
    }
  }

  if (bottom >= 0) {
    const footerRows:string[]=[]
    for (let i = bottom + 1; i < Math.min(term.rows, bottom + 12); i++) {
      const text = row(i)
      if (/^\[ttmux-/.test(text.trim())) break
      footerRows.push(text)
      observeBackground(text)
      const shells = extractBackgroundShellCount(text, true)
      if (shells > 0) {
        backgroundRunning = true
        backgroundShellCount = Math.max(backgroundShellCount, shells)
      }
    }
    const controls=footerRows.join(' ')
    if(footerRows.length>1)observeBackground(controls)
    if(manageTasksHint.test(controls)&&!/\b0 (?:local |background )?(?:agents?|tasks?|shells?)\b/i.test(controls))backgroundRunning=true
  } else if (!inp.backgroundOverlay) {
    // Ink 重画可能暂时缺少输入框。只接受紧贴底部的原生计数和管理快捷键。
    for(let i=term.rows-1;i>=Math.max(0,term.rows-6);i--){
      const text=row(i).trim()
      if(!text||/^\[ttmux-/.test(text))continue
      if(manageTasksHint.test(text)&&(/^\d+\s+/.test(text)||footerMode.test(text)))observeBackground(text)
      break
    }
  }

  if (top > 0) {
    // 扫描提示框上边框紧邻上方区域，同时检查后台任务/shell 提示与原生 spinner 行
    let idx = top - 1
    let checked = 0
    while (idx >= 0 && checked < 8) {
      const line = buf.getLine(buf.baseY + idx)
      const text = row(idx)
      if (!text.trim()) { idx--; continue }
      checked++
      if(/^\s*[○◔◐◕●◈◇]\s*(?:low|medium|high|xhigh|max) · \/effort\b/i.test(text)){idx--;continue}
      if(runtimeDone.test(text)){
        observeBackground(text)
        break
      }
      if(runtimeStickyNoticePattern.test(text)||runtimeSpinnerPattern.test(text))observeBackground(text)
      const shells = extractBackgroundShellCount(text)
      if (shells > 0) {
        backgroundRunning = true
        backgroundShellCount = Math.max(backgroundShellCount, shells)
      }
      if (runtimeStickyNoticePattern.test(text) || runtimeSpinnerDetailPattern.test(text)) {
        idx--
        continue
      }
      if (!statusText && line && !line.isWrapped && runtimeSpinnerPattern.test(text)) {
        const firstCol = Math.max(0, text.search(/\S/u))
        const first = line.getCell(firstCol)
        const rgb = first?.getFgColor() ?? 0
        const neutral = !!first && !first.isDim() && !first.isInvisible() && (
          first.isFgDefault() ||
          (first.isFgPalette() && ([0, 7, 8, 15].includes(rgb) || (rgb >= 232 && rgb <= 255))) ||
          (first.isFgRGB() && (rgb >> 16) === ((rgb >> 8) & 255) && ((rgb >> 8) & 255) === (rgb & 255))
        )
        const statusMark = !!first && !first.isInvisible() && !first.isInverse() && !neutral
        if (statusMark) statusText = text.trim()
      }
      break
    }
  }

  const waitingAgentCount = inp.phase==='busy' ? waitingAgentsAbove(row,top) : 0
  if(waitingAgentCount)backgroundAgentCount=Math.max(backgroundAgentCount,waitingAgentCount)
  if(backgroundAgentCount>0||backgroundTaskCount>0||backgroundShellCount>0)backgroundRunning=true
  const approval = f?.phase === 'approval' || inp.phase === 'approval'
  const screenBusy = !approval && Boolean(
    statusText ||
    f?.phase === 'busy' ||
    inp.phase === 'busy' ||
    inp.nativeInput === 'busy',
  )
  const menu = !approval && !inp.backgroundOverlay && !backgroundRunning && !screenBusy && (f?.phase === 'menu' || inp.phase === 'menu')

  let phase: TerminalRuntimeState['phase']
  if (approval) phase = 'approval'
  else if (menu) phase = 'menu'
  else if (screenBusy || backgroundRunning) phase = 'busy'
  else if (f?.phase === 'idle' || f?.phase === 'draft') phase = f.phase
  else if (inp.phase === 'idle' || inp.phase === 'draft') phase = inp.phase
  else phase = 'unknown'

  return {
    phase,
    screenBusy,
    backgroundRunning,
    ...(backgroundAgentCount > 0 ? { backgroundAgentCount } : {}),
    ...(backgroundTaskCount > 0 ? { backgroundTaskCount } : {}),
    ...(waitingAgentCount ? { waitingAgentCount } : {}),
    ...(backgroundShellCount > 0 ? { backgroundShellCount } : {}),
    ...(backgroundShellLabel ? { backgroundShellLabel } : {}),
    ...(inp.backgroundOverlay ? { backgroundOverlay: inp.backgroundOverlay } : {}),
    ...(statusText && !approval ? { statusText } : {}),
  }
}
