import type { Terminal } from '@xterm/xterm'
import { readTerminalInputState, type LocalTerminalInput } from './sessionFooter'

export type TerminalPromptKind = 'approval' | 'plan' | 'question' | 'choice' | 'confirm'

export interface TerminalPromptOption {
  index: number
  number?: number
  label: string
  description?: string
  selected: boolean
  checked?: boolean
  freeText: boolean
  isSubmit?: boolean
}

export interface TerminalPromptTab {
  label: string
  done: boolean
  active: boolean
  isSubmit?: boolean
}

export interface TerminalInteractivePrompt {
  /** 标识同一题/同一审批框本身（多选勾选或光标移动时保持不变，翻题或新审批时变化） */
  id: string
  /** 包含选中光标与勾选状态的完整签名，用于渲染层去重 */
  signature: string
  kind: TerminalPromptKind
  badge: string
  title: string
  contextLines: string[]
  tabs?: TerminalPromptTab[]
  activeTabIndex?: number
  isSubmitTab?: boolean
  options: TerminalPromptOption[]
  selectedIndex: number
  multiSelect: boolean
  canCancel: boolean
  hint?: string
  confirmDefault?: 'yes' | 'no'
}

export type PromptAction =
  | { type: 'select'; index: number }
  | { type: 'toggle'; index: number }
  | { type: 'text'; index: number; text: string }
  | { type: 'submit'; index?: number }
  | { type: 'cancel' }
  | { type: 'prevTab' }
  | { type: 'nextTab' }
  | { type: 'gotoTab'; index: number }
  | { type: 'skip' }

export interface KeystrokeStep {
  data: string
  delayMs: number
}

const RULE_LINE = /^\s*(?:[─━═]{5,}|╭[─━]+╮|╰[─━]+╯|┌[─━]+┐|└[─━]+┘|├[─━]+┤)\s*$/u
const SCROLL_OVERFLOW_LINE = /^\s*[↑↓]\s+\d+\s+more\s+lines?\s*$/iu
const BOX_WRAP = /^\s*[│┃]\s?(.*?)\s?[│┃]\s*$/u
const LEFT_QUOTE_BAR = /^\s*[│┃]\s?(.*)$/u
const CJK_CHAR = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef“”‘’]/u
const INTERRUPT_OR_RUNNING = /(?:^|[·•|]\s*|\s{2,})(?:esc to interrupt|esc to cancel[^·•|]*\brunning\b|\? for shortcuts|←\/→ to adjust effort)(?:$|\s*[·•|])/i
const ACTION_HINT = /(?:^|[·•|]\s*|\s{2,})(?:esc to (?:cancel|deny|close|go back|exit)|tab to (?:amend|switch|navigate)|tab\/arrow keys to navigate|←\/→ to (?:switch|navigate)|enter to (?:select|confirm|submit|continue)|space to (?:toggle|select)|↑\/↓ to (?:navigate|move|select)|ctrl-?g to edit|ctrl\+e to explain)(?:\s|$|[·•|])/i
const CANCEL_HINT = /\besc to (?:cancel|deny|close|go back|exit)\b/i
const APPROVAL_HINT = /\b(?:esc to deny|tab to amend|ctrl\+e to explain)\b/i
const MULTI_HINT = /\bspace to (?:toggle|select)\b/i
const NUMBERED_OPTION = /^(\s*)([❯›>])?\s*(\d{1,2})\.\s*(?:\[([ xX✓✔●]?)\]\s*|([☐☑✓✔])\s*)?(.*)$/u
const CHECKBOX_OPTION = /^(\s*)([❯›>])?\s*(?:\[([ xX✓✔●]?)\]|([☐☑✓✔]))\s+(.+)$/u
const CURSOR_OPTION = /^(\s*)([❯›>])\s+(.+)$/u
const SHORT_ACTION_LABEL = /^(?:submit(?:\s+answers?)?|next|confirm|done|continue|cancel|back|skip|yes(?:,\s*[^.]{0,40})?|no(?:,\s*[^.]{0,40})?|chat about this|提交|下一步|确认|取消|跳过|返回)$/i
const SUBMIT_LABEL = /^(?:submit(?:\s+answers?)?|next|confirm|done|continue|提交|下一步|确认)$/i
const REVIEW_TITLE = /^(?:review your answers|ready to submit(?: your answers)?|submit your answers)[?:：？]?$/i
const REVIEW_ACTION = /^(?:submit(?:\s+(?:your\s+)?answers?)?|提交(?:答案)?)$/i
const SUBMIT_HINT = /(?:^|[·•|]\s*)(?:press )?enter to submit(?: (?:your )?answers?)?(?:$|\s*[·•|])/i
const FREE_TEXT_LABEL = /^(?:type\s+(?:something|here|a\s+custom|your\s+own|custom)|other\b|tell\s+claude\b|no,\s*(?:and\s*)?tell\s+claude\b|custom\s+(?:answer|response|input)|自定义|输入其他|其他(?:（|\(|：|:|$))/i
const INTERNAL_MENU_TITLE = /^(?:select\s+model|choose\s+model|models?\b|select\s+(?:reasoning\s+)?effort|reasoning\s+effort|effort\s+level|choose\s+a?\s*theme|select\s+(?:a\s+)?theme|resume\s+session|select\s+a?\s*session|settings\b|configure\b|manage\s+mcp|permissions\b)/i
const MODEL_OPTION = /^(?:default\s*\(recommended\)|sonnet\b|opus\b|haiku\b|claude-(?:sonnet|opus|haiku|fable)|opusplan\b)/i
const TOOL_HEADER = /^(?:(Bash|Read|Edit|Write|MultiEdit|NotebookEdit|WebFetch|WebSearch|Glob|Grep|Agent|Skill|MCP)\b(?:\s+(?:command|file|tool))?|Fetch\b|Run\s+command\b)/i
const CONFIRM_END = /^(.+?)\s*(?:\[(y\/n|Y\/n|y\/N|yes\/no|Yes\/No)\]|\((y\/n|Y\/n|y\/N|yes\/no|Yes\/No)\))\s*:?\s*$/

function stripBox(line: string): string {
  const m = BOX_WRAP.exec(line)
  return m ? m[1] : line
}

function joinWrappedSegment(prev: string, next: string): string {
  const a = prev.trimEnd()
  const b = next.trimStart()
  if (!a) return b
  if (!b) return a
  const lastChar = a.charAt(a.length - 1)
  const firstChar = b.charAt(0)
  return CJK_CHAR.test(lastChar) || CJK_CHAR.test(firstChar) ? a + b : `${a} ${b}`
}

function isFreeTextOption(label: string): boolean {
  const trimmed = label.trim()
  return FREE_TEXT_LABEL.test(trimmed) || /\btell claude what to\b/i.test(trimmed)
}

function parseCheckboxMark(bracket?: string, symbol?: string): boolean | undefined {
  if (bracket !== undefined) return /[xX✓✔●]/.test(bracket)
  if (symbol !== undefined) return /[☑✓✔]/.test(symbol)
  return undefined
}

interface AnsiCharStyle {
  inverse: boolean
  hasBg: boolean
  bold: boolean
  fg: string
}

function parseAnsiCharStyles(styled: string): { plain: string; styles: AnsiCharStyle[] } {
  let plain = ''
  const styles: AnsiCharStyle[] = []
  let inverse = false
  let hasBg = false
  let bold = false
  let fg = ''
  const re = /\x1b\[([0-9;?]*)m/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(styled)) !== null) {
    const chunk = styled.slice(last, m.index).replace(/\u00a0/g, ' ')
    for (let i = 0; i < chunk.length; i++) {
      plain += chunk[i]
      styles.push({ inverse, hasBg, bold, fg })
    }
    const rawParams = m[1]
    if (!rawParams) {
      inverse = false
      hasBg = false
      bold = false
      fg = ''
    } else {
      const nums = rawParams.split(';').map(s => Number(s))
      for (let i = 0; i < nums.length; i++) {
        const code = nums[i]
        if (code === 0) {
          inverse = false
          hasBg = false
          bold = false
          fg = ''
        } else if (code === 1) {
          bold = true
        } else if (code === 22) {
          bold = false
        } else if (code === 7) {
          inverse = true
        } else if (code === 27) {
          inverse = false
        } else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
          fg = String(code)
        } else if (code === 39) {
          fg = ''
        } else if (code === 38) {
          if (nums[i + 1] === 5 && i + 2 < nums.length) {
            fg = `38;5;${nums[i + 2]}`
            i += 2
          } else if (nums[i + 1] === 2 && i + 4 < nums.length) {
            fg = `38;2;${nums[i + 2]};${nums[i + 3]};${nums[i + 4]}`
            i += 4
          }
        } else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
          hasBg = true
        } else if (code === 49) {
          hasBg = false
        } else if (code === 48) {
          hasBg = true
          if (nums[i + 1] === 5) i += 2
          else if (nums[i + 1] === 2) i += 4
        }
      }
    }
    last = re.lastIndex
  }
  const tail = styled.slice(last).replace(/\u00a0/g, ' ')
  for (let i = 0; i < tail.length; i++) {
    plain += tail[i]
    styles.push({ inverse, hasBg, bold, fg })
  }
  return { plain, styles }
}

function detectStyledActiveTab(tabs: TerminalPromptTab[], styledLine?: string): number {
  if (!styledLine || !styledLine.includes('\x1b[')) return -1
  const { plain, styles } = parseAnsiCharStyles(styledLine)
  if (!plain || styles.length !== plain.length) return -1
  const spans: Array<{ start: number; end: number }> = []
  let cursor = 0
  for (const tab of tabs) {
    const idx = plain.indexOf(tab.label, cursor)
    if (idx < 0) return -1
    spans.push({ start: idx, end: idx + tab.label.length })
    cursor = idx + tab.label.length
  }
  const highlighted: number[] = []
  const styleKeys: string[] = []
  for (let i = 0; i < spans.length; i++) {
    const { start, end } = spans[i]
    let invOrBg = false
    const keyCounts = new Map<string, number>()
    for (let pos = start; pos < end; pos++) {
      if (/\s/.test(plain[pos])) continue
      const st = styles[pos]
      if (st.inverse || st.hasBg) invOrBg = true
      const k = `${st.bold ? 'b' : ''}|${st.fg}`
      keyCounts.set(k, (keyCounts.get(k) || 0) + 1)
    }
    if (invOrBg) highlighted.push(i)
    let bestKey = ''
    let bestCount = -1
    for (const [k, cnt] of keyCounts) {
      if (cnt > bestCount) {
        bestKey = k
        bestCount = cnt
      }
    }
    styleKeys.push(bestKey)
  }
  if (highlighted.length === 1) return highlighted[0]
  // 若无反色/背景色，检查是否有唯一一个非空样式（例如单独加粗或高亮前景色）的页签
  const freq = new Map<string, number>()
  for (const k of styleKeys) freq.set(k, (freq.get(k) || 0) + 1)
  const uniqueStyled = styleKeys
    .map((k, idx) => (k !== '|' && freq.get(k) === 1 ? idx : -1))
    .filter(idx => idx >= 0)
  if (uniqueStyled.length === 1) return uniqueStyled[0]
  return -1
}

function parseTabBar(line: string, styledLine?: string): TerminalPromptTab[] | undefined {
  const stripped = line.replace(/^\s*[←◄]\s*/, '').replace(/\s*[→►]\s*$/, '').trim()
  if (!stripped) return undefined
  const matches = [...stripped.matchAll(/(?:([☐☑✓✔])|\[([ xX✓✔])\])\s*([^☐☑✓✔\[\]]+?)(?=\s+(?:[☐☑✓✔]|\[[ xX✓✔]\])|$)/gu)]
  if (matches.length < 2) return undefined
  const tabs: TerminalPromptTab[] = []
  for (const m of matches) {
    const label = m[3].trim()
    if (!label) continue
    const done = m[1] ? /[☑✓✔]/.test(m[1]) : /[xX✓✔]/.test(m[2] || '')
    const isSubmit = /^submit$/i.test(label)
    tabs.push({ label, done, active: false, ...(isSubmit ? { isSubmit: true } : {}) })
  }
  if (tabs.length < 2) return undefined
  const styledActive = detectStyledActiveTab(tabs, styledLine)
  if (styledActive >= 0 && styledActive < tabs.length) {
    tabs[styledActive].active = true
  } else {
    let activeAssigned = false
    for (const tab of tabs) {
      if (!tab.done && !tab.isSubmit) {
        tab.active = true
        activeAssigned = true
        break
      }
    }
    if (!activeAssigned) tabs[tabs.length - 1].active = true
  }
  return tabs
}

function isInternalControlMenu(title: string, options: TerminalPromptOption[], hint: string): boolean {
  if (INTERNAL_MENU_TITLE.test(title.trim())) return true
  if (/←\/→ to adjust effort/i.test(hint)) return true
  if (
    options.length >= 2 &&
    !/do you want|would you like|proceed|allow|permission|question|which|how|what/i.test(title) &&
    options.filter(o => MODEL_OPTION.test(o.label.trim())).length >= Math.min(2, options.length)
  ) {
    return true
  }
  return false
}

function detectToolBadge(contextLines: string[], title: string): string | undefined {
  for (const line of [title, ...contextLines]) {
    const m = TOOL_HEADER.exec(line.trim())
    if (m) return m[1] || 'Bash'
  }
  if (/\b(?:make this edit|edit to|write to)\b/i.test(title)) return 'Edit'
  if (/\b(?:run this command|bash command)\b/i.test(title)) return 'Bash'
  return undefined
}

function buildIds(
  kind: TerminalPromptKind,
  title: string,
  tabs: TerminalPromptTab[] | undefined,
  options: TerminalPromptOption[],
  contextLines: string[],
  selectedIndex: number,
): { id: string; signature: string } {
  const id = JSON.stringify([
    kind,
    title,
    tabs?.map(t => [t.label, t.done, t.active]) ?? null,
    options.map(o => [o.number ?? null, o.label, o.freeText, !!o.isSubmit]),
  ])
  const signature = JSON.stringify([
    id,
    selectedIndex,
    options.map(o => o.checked ?? null),
    contextLines.slice(0, 6),
  ])
  return { id, signature }
}

/**
 * 纯函数解析终端视口逻辑行中的 Claude Code / CLI 交互式询问、工具确认、计划确认与多选问卷。
 * 调用方在标准聊天输入框处于 idle / draft / busy 时应直接跳过，避免正文列表误判。
 */
export function parseTerminalPromptLines(
  rawLines: readonly string[],
  rawStyledLines?: readonly string[],
): TerminalInteractivePrompt | undefined {
  const lines = rawLines.map(line => stripBox(line).replace(/\u00a0/g, ' ').trimEnd())
  const styledOffset = rawStyledLines && rawStyledLines.length === rawLines.length ? 0 : -1
  let end = lines.length - 1
  while (end >= 0 && !lines[end].trim()) end--
  if (end < 0) return undefined

  // 1. 先检查底部 6 条非空逻辑行是否存在原生交互提示栏（Esc to cancel / Enter to select / Tab to amend 等）
  let hintIdx = -1
  let hintText = ''
  const nonEmptyTail: number[] = []
  for (let i = end; i >= 0 && nonEmptyTail.length < 6; i--) {
    if (lines[i].trim()) nonEmptyTail.push(i)
  }
  for (let k = 0; k < nonEmptyTail.length; k++) {
    const idx = nonEmptyTail[k]
    const trimmed = lines[idx].trim()
    if (INTERRUPT_OR_RUNNING.test(trimmed)) return undefined
    // A wrapped footer can end in "submit · Esc to cancel", which also matches Esc alone.
    if (idx > 0 && /^(?:press )?enter(?: to)?$/i.test(lines[idx - 1].trim())) {
      const joined = lines[idx - 1].trim() + ' ' + trimmed
      if (SUBMIT_HINT.test(joined)) {
        hintIdx = idx - 1
        hintText = joined
        break
      }
    }
    if (ACTION_HINT.test(trimmed) || SUBMIT_HINT.test(trimmed)) {
      hintIdx = idx
      hintText = trimmed
      break
    }
    // 跳过带标题的底部分割线（如 `───── 会话名 ─`），避免与上方单行提示栏错误拼接
    if (/^[─━═]{5,}/.test(trimmed)) continue
    if (k + 1 < nonEmptyTail.length) {
      const prevIdx = nonEmptyTail[k + 1]
      if (idx - prevIdx === 1) {
        const prevTrimmed = lines[prevIdx].trim()
        if (ACTION_HINT.test(prevTrimmed)) {
          hintIdx = prevIdx
          hintText = prevTrimmed
          break
        }
        const joined = `${prevTrimmed} ${trimmed}`.replace(/\s+/g, ' ')
        if (INTERRUPT_OR_RUNNING.test(joined)) return undefined
        if (ACTION_HINT.test(joined) || SUBMIT_HINT.test(joined)) {
          hintIdx = prevIdx
          hintText = joined
          break
        }
      }
    }
  }

  // 2. 若无原生操作栏，检查末行是否为经典 [Y/n] / (y/N) 确认提示
  if (hintIdx < 0) {
    const lastLine = lines[end].trim()
    if (lastLine.length <= 200 && !/^❯/.test(lastLine)) {
      const m = CONFIRM_END.exec(lastLine)
      if (m) {
        const question = m[1].trim()
        if (question.length >= 3) {
          const token = m[2] || m[3] || 'Y/n'
          const defaultNo = token.startsWith('y/N')
          const options: TerminalPromptOption[] = [
            { index: 0, number: 1, label: '是 (Y)', selected: !defaultNo, freeText: false },
            { index: 1, number: 2, label: '否 (N)', selected: defaultNo, freeText: false },
          ]
          const contextLines: string[] = []
          for (let i = Math.max(0, end - 6); i < end; i++) {
            const t = lines[i].trim()
            if (t && !RULE_LINE.test(t)) contextLines.push(t)
          }
          const selectedIndex = defaultNo ? 1 : 0
          const { id, signature } = buildIds('confirm', question, undefined, options, contextLines, selectedIndex)
          return {
            id,
            signature,
            kind: 'confirm',
            badge: '终端确认',
            title: question,
            contextLines: contextLines.slice(-6),
            options,
            selectedIndex,
            multiSelect: false,
            canCancel: true,
            confirmDefault: defaultNo ? 'no' : 'yes',
            hint: `输入 y / n 确认（默认 ${defaultNo ? '否' : '是'}）`,
          }
        }
      }
    }
    return undefined
  }

  // 3. 从提示栏上方紧邻区域向上解析连续选项块（跳过空行、分割线及折叠行数提示如 ↑ 61 more lines）
  let scanEnd = hintIdx - 1
  let skipped = 0
  while (
    scanEnd >= 0 &&
    skipped < 4 &&
    (!lines[scanEnd].trim() || RULE_LINE.test(lines[scanEnd]) || SCROLL_OVERFLOW_LINE.test(lines[scanEnd]))
  ) {
    scanEnd--
    skipped++
  }
  if (scanEnd < 0) return undefined

  interface RawParsedItem {
    lineIndex: number
    indent: number
    cursor: boolean
    number?: number
    checked?: boolean
    label: string
    descriptions: string[]
    unnumberedAction?: boolean
  }

  const parsedItems: RawParsedItem[] = []
  const pendingDesc: { lineIndex: number; indent: number; text: string }[] = []
  let optionRegionTop = scanEnd
  let baseMarkerIndent: number | undefined
  let sawNumbered = false
  let sawCheckbox = false

  const flushDescInto = (item: RawParsedItem) => {
    if (!pendingDesc.length) return
    pendingDesc.reverse()
    for (const d of pendingDesc) item.descriptions.push(d.text)
    pendingDesc.length = 0
  }

  const isIntraOptionRule = (ruleIdx: number): boolean => {
    if (parsedItems.length === 0) return false
    const lowestNumber = parsedItems.reduce<number | undefined>((min, it) => {
      if (it.number === undefined) return min
      return min === undefined || it.number < min ? it.number : min
    }, undefined)
    if (lowestNumber === 1) return false
    const onlyUnnumbered = !sawNumbered && !sawCheckbox && parsedItems.every(it => it.unnumberedAction)
    if (lowestNumber === undefined && !onlyUnnumbered && !sawCheckbox) return false

    let probe = ruleIdx - 1
    if (probe >= 0 && !lines[probe].trim()) probe--
    if (probe < 0) return false
    const candidate = lines[probe]
    if (!candidate.trim() || RULE_LINE.test(candidate)) return false

    const matchesExpectedOption = (lineText: string): boolean => {
      const nm = NUMBERED_OPTION.exec(lineText)
      if (nm) {
        const n = Number(nm[3])
        return lowestNumber !== undefined ? n === lowestNumber - 1 : n >= 1
      }
      if (CHECKBOX_OPTION.test(lineText)) return lowestNumber === undefined
      return false
    }

    if (matchesExpectedOption(candidate)) return true

    // 允许分割线正上方是上一个选项的缩进说明文字（最多回看 4 行找到对应选项）
    const indent = candidate.length - candidate.trimStart().length
    if (indent >= 3) {
      for (let j = probe - 1; j >= Math.max(0, probe - 4); j--) {
        const up = lines[j]
        if (!up.trim() || RULE_LINE.test(up)) break
        if (matchesExpectedOption(up)) return true
        if (up.length - up.trimStart().length < 3) break
      }
    }
    return false
  }

  let sawTopOverflow = false
  for (let i = scanEnd; i >= Math.max(0, scanEnd - 65); i--) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (!trimmed) {
      if (parsedItems.length === 0) continue
      // 选项之间最多容忍 1 个空行（如选项带说明后与 Submit 或分割线之间空一行）
      const prevLine = i > 0 ? lines[i - 1] : ''
      const prevNonEmpty = prevLine.trim()
      if (
        prevNonEmpty &&
        (NUMBERED_OPTION.test(prevLine) || CHECKBOX_OPTION.test(prevLine) || (RULE_LINE.test(prevLine) && isIntraOptionRule(i - 1)))
      ) {
        continue
      }
      break
    }
    if (SCROLL_OVERFLOW_LINE.test(raw)) {
      if (parsedItems.length > 0) sawTopOverflow = true
      continue
    }
    if (RULE_LINE.test(raw)) {
      if (isIntraOptionRule(i)) continue
      break
    }

    const numMatch = NUMBERED_OPTION.exec(raw)
    if (numMatch) {
      const indent = numMatch[1].length
      const cursor = Boolean(numMatch[2])
      const num = Number(numMatch[3])
      const checked = parseCheckboxMark(numMatch[4], numMatch[5])
      const rawLabel = numMatch[6].trim()
      const label = rawLabel || (cursor ? 'Type something.' : '')
      if (label) {
        const item: RawParsedItem = { lineIndex: i, indent, cursor, number: num, checked, label, descriptions: [] }
        flushDescInto(item)
        parsedItems.push(item)
        optionRegionTop = i
        sawNumbered = true
        if (checked !== undefined) sawCheckbox = true
        if (baseMarkerIndent === undefined) baseMarkerIndent = indent
        continue
      }
    }

    const chkMatch = CHECKBOX_OPTION.exec(raw)
    if (chkMatch) {
      const indent = chkMatch[1].length
      const cursor = Boolean(chkMatch[2])
      const checked = parseCheckboxMark(chkMatch[3], chkMatch[4])
      const label = chkMatch[5].trim()
      if (label) {
        const item: RawParsedItem = { lineIndex: i, indent, cursor, checked, label, descriptions: [] }
        flushDescInto(item)
        parsedItems.push(item)
        optionRegionTop = i
        sawCheckbox = true
        if (baseMarkerIndent === undefined) baseMarkerIndent = indent
        continue
      }
    }

    const curMatch = CURSOR_OPTION.exec(raw)
    if (curMatch && !/^❯\s*$/.test(trimmed)) {
      const indent = curMatch[1].length
      const label = curMatch[3].trim()
      const item: RawParsedItem = { lineIndex: i, indent, cursor: true, label, descriptions: [], unnumberedAction: true }
      flushDescInto(item)
      parsedItems.push(item)
      optionRegionTop = i
      if (baseMarkerIndent === undefined) baseMarkerIndent = indent
      continue
    }

    const leadingSpaces = raw.length - raw.trimStart().length
    // 底部无编号短动作项（如 Submit / Next / Cancel / Yes / No）
    if (
      SHORT_ACTION_LABEL.test(trimmed) &&
      (parsedItems.length === 0 || (baseMarkerIndent !== undefined && leadingSpaces <= baseMarkerIndent + 3))
    ) {
      const item: RawParsedItem = {
        lineIndex: i,
        indent: leadingSpaces,
        cursor: false,
        label: trimmed,
        descriptions: [],
        unnumberedAction: true,
      }
      flushDescInto(item)
      parsedItems.push(item)
      optionRegionTop = i
      if (baseMarkerIndent === undefined) baseMarkerIndent = leadingSpaces
      continue
    }

    // 缩进较深的行视为前一个选项的说明文字（从下往上扫，先暂存，遇到上方选项时挂上去）
    if (leadingSpaces >= 3 && pendingDesc.length < 10) {
      pendingDesc.push({ lineIndex: i, indent: leadingSpaces, text: trimmed })
      continue
    }

    break
  }

  parsedItems.reverse()
  // AskUserQuestion 的复核页有时只有一个提交项，或只在底栏指明 Enter to submit。
  // 仅为明确的复核页补出回车动作，普通菜单仍须有多项和唯一光标。
  if (!parsedItems.length && SUBMIT_HINT.test(hintText)) {
    for (let i = scanEnd; i >= Math.max(0, hintIdx - 32); i--) {
      const row = lines[i]
      if (RULE_LINE.test(row) || NUMBERED_OPTION.test(row) || CURSOR_OPTION.test(row) || CHECKBOX_OPTION.test(row)) break
      if (REVIEW_TITLE.test(row.trim())) {
        optionRegionTop = hintIdx
        parsedItems.push({ lineIndex: hintIdx, indent: 0, cursor: true, label: 'Submit answers', descriptions: [] })
        break
      }
    }
  }
  const single = parsedItems.length === 1 ? parsedItems[0] : undefined
  if (!parsedItems.length || (single && (single.checked !== undefined || !REVIEW_ACTION.test(single.label)))) return undefined
  if (single && SUBMIT_HINT.test(hintText)) single.cursor = true

  // 若仅有无编号项，要求存在光标标记且不含任意非选项长段落
  const selectedIndices = parsedItems.map((it, idx) => (it.cursor ? idx : -1)).filter(idx => idx >= 0)
  if (selectedIndices.length !== 1) return undefined
  const selectedIndex = selectedIndices[0]

  // 校验编号连续性（防止误吞正文里不连续的编号列表；若顶部有滚动折叠提示允许从 >1 开始）
  if (sawNumbered) {
    const numbered = parsedItems.filter(it => it.number !== undefined)
    if ((!single && numbered.length < 2) || (!sawTopOverflow && numbered[0].number !== 1)) return undefined
    for (let i = 1; i < numbered.length; i++) {
      if (numbered[i].number !== numbered[i - 1].number! + 1) return undefined
    }
  }

  const multiSelect = sawCheckbox || MULTI_HINT.test(hintText)
  const options: TerminalPromptOption[] = parsedItems.map((item, idx) => {
    const freeText = isFreeTextOption(item.label)
    const isSubmit = item.checked === undefined && (
      (multiSelect && SUBMIT_LABEL.test(item.label.trim())) ||
      REVIEW_ACTION.test(item.label.trim())
    )
    return {
      index: idx,
      ...(item.number !== undefined ? { number: item.number } : {}),
      label: item.label,
      ...(item.descriptions.length ? { description: item.descriptions.reduce(joinWrappedSegment, '') } : {}),
      selected: item.cursor,
      ...(item.checked !== undefined ? { checked: item.checked } : {}),
      freeText,
      ...(isSubmit ? { isSubmit: true } : {}),
    }
  })

  // 4. 在选项块上方提取多题页签、问题标题与上下文摘要
  const headerRaw: Array<{ lineIndex: number; text: string; quoted: boolean; breakBefore: boolean }> = []
  let blankRun = 0
  let sawBlank = false
  for (let i = optionRegionTop - 1; i >= Math.max(0, optionRegionTop - 32); i--) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (RULE_LINE.test(raw)) break
    if (!trimmed) {
      blankRun++
      sawBlank = true
      if (blankRun >= 3 && headerRaw.length > 0) break
      continue
    }
    const qm = LEFT_QUOTE_BAR.exec(raw)
    if (qm) {
      const inner = qm[1].trim()
      if (!inner) {
        blankRun++
        sawBlank = true
        if (blankRun >= 3 && headerRaw.length > 0) break
        continue
      }
      blankRun = 0
      headerRaw.push({ lineIndex: i, text: inner, quoted: true, breakBefore: sawBlank })
      sawBlank = false
      continue
    }
    blankRun = 0
    headerRaw.push({ lineIndex: i, text: trimmed, quoted: false, breakBefore: sawBlank })
    sawBlank = false
  }
  headerRaw.reverse()

  let tabs: TerminalPromptTab[] | undefined
  const cleanedHeader: string[] = []
  let prevQuoted = false
  for (let idx = 0; idx < headerRaw.length; idx++) {
    const entry = headerRaw[idx]
    if (!tabs && !entry.quoted) {
      const styledLine = styledOffset === 0 && rawStyledLines ? rawStyledLines[entry.lineIndex] : undefined
      const parsedTabs = parseTabBar(entry.text, styledLine)
      if (parsedTabs) {
        tabs = parsedTabs
        prevQuoted = false
        continue
      }
    }
    // 还原顺序后，相邻行之间是否存在空行由“后一行在反扫时记录的前置空行标记”决定；
    // 但由于反扫时 breakBefore 标在上方那一行上，合并判断应看上一条（上方行）的 breakBefore。
    const hadGapBefore = idx > 0 && headerRaw[idx - 1].breakBefore
    if (entry.quoted && prevQuoted && !hadGapBefore && cleanedHeader.length > 0) {
      cleanedHeader[cleanedHeader.length - 1] = joinWrappedSegment(cleanedHeader[cleanedHeader.length - 1], entry.text)
    } else {
      cleanedHeader.push(entry.text)
    }
    prevQuoted = entry.quoted
  }

  const reviewIdx = cleanedHeader.findIndex(line => REVIEW_TITLE.test(line))
  const submit = options.find(o => o.isSubmit && REVIEW_ACTION.test(o.label))
  const review = Boolean(submit && !multiSelect && (
    reviewIdx >= 0 || /answers?|答案/i.test(submit.label) || tabs?.some(t => t.isSubmit) || SUBMIT_HINT.test(hintText)
  ))
  if (single && !review) return undefined
  let titleIdx = review ? reviewIdx : -1
  for (let i = cleanedHeader.length - 1; titleIdx < 0 && i >= 0; i--) {
    const l = cleanedHeader[i]
    if (/[?？]$/.test(l) || /^(?:do you want|would you like|allow\b|ready to\b|review your answers|select\b|choose\b|which\b|how\b|what\b|请|是否|确认)/i.test(l)) {
      titleIdx = i
      break
    }
  }
  if (titleIdx < 0 && cleanedHeader.length > 0) titleIdx = cleanedHeader.length - 1

  const title = titleIdx >= 0 ? cleanedHeader[titleIdx] : '终端正在等待你的选择'
  const contextLines = cleanedHeader
    .filter((_, idx) => idx !== titleIdx)
    .slice(-12)

  if (isInternalControlMenu(title, options, hintText)) return undefined

  // 5. 归类提示类型与徽标
  let kind: TerminalPromptKind
  let badge: string
  const isPlan =
    /\b(?:would you like to proceed|ready to code|claude's plan|exit plan)\b/i.test(title) ||
    options.some(o => /\b(?:auto-accept edits|manually approve edits|clear context and auto-accept)\b/i.test(o.label)) ||
    /\bctrl-?g to edit\b/i.test(hintText)
  const isApproval =
    /\b(?:do you want to|allow this|permission|proceed\?)\b/i.test(title) ||
    APPROVAL_HINT.test(hintText) ||
    Boolean(detectToolBadge(contextLines, title))
  const isQuestion =
    review ||
    Boolean(tabs?.length) ||
    multiSelect ||
    (!isPlan && !isApproval && (options.some(o => o.freeText) || /\benter to select\b/i.test(hintText)))

  if (isQuestion) {
    kind = 'question'
    badge = multiSelect ? '多选问题' : '请选择'
  } else if (isPlan) {
    kind = 'plan'
    badge = '计划确认'
  } else if (isApproval) {
    kind = 'approval'
    badge = detectToolBadge(contextLines, title) || '需要确认'
  } else {
    kind = 'choice'
    badge = '终端选择'
  }

  const activeTabIndex = tabs ? tabs.findIndex(t => t.active) : -1
  const isSubmitTab = Boolean(
    review || (activeTabIndex >= 0 && tabs?.[activeTabIndex]?.isSubmit),
  )

  const { id, signature } = buildIds(kind, title, tabs, options, contextLines, selectedIndex)
  return {
    id,
    signature,
    kind,
    badge: isSubmitTab ? '确认提交' : badge,
    title,
    contextLines,
    ...(tabs ? { tabs, activeTabIndex } : {}),
    ...(isSubmitTab ? { isSubmitTab: true } : {}),
    options,
    selectedIndex,
    multiSelect,
    canCancel: CANCEL_HINT.test(hintText),
    hint: hintText,
  }
}

/**
 * 从本地无头 xterm 视口读取交互式提示。
 * 当标准聊天输入框处于 idle / draft / busy 时直接返回 undefined，彻底杜绝正常对话误触发。
 */
export function readTerminalPrompt(
  term: Pick<Terminal, 'buffer' | 'rows' | 'cols'>,
  inputState?: LocalTerminalInput,
): TerminalInteractivePrompt | undefined {
  const state = inputState ?? readTerminalInputState(term)
  if (state.backgroundOverlay || state.phase === 'idle' || state.phase === 'draft' || state.phase === 'busy') return undefined
  const buf = term.buffer.active

  const logicalLines: string[] = []
  const styledLines: string[] = []
  for (let i = 0; i < term.rows; i++) {
    const line = buf.getLine(buf.baseY + i)
    if (!line) {
      logicalLines.push('')
      styledLines.push('')
      continue
    }
    const nextWrapped = i + 1 < term.rows && Boolean(buf.getLine(buf.baseY + i + 1)?.isWrapped)
    const text = line.translateToString(!nextWrapped)
    // 合成最小 ANSI 样式标记（反色 / 背景色 / 粗体），让 parseTabBar 准确识别激活页签。
    let styledRow = ''
    let inHighlight = false
    const colCount = Math.min(term.cols, line.length)
    for (let c = 0; c < colCount; c++) {
      const cell = line.getCell(c)
      if (!cell) continue
      const w = cell.getWidth()
      if (w === 0) continue
      const ch = cell.getChars() || ' '
      const hl = Boolean(cell.isInverse() || cell.getBgColorMode() !== 0)
      if (hl !== inHighlight) {
        styledRow += hl ? '\x1b[7m' : '\x1b[27m'
        inHighlight = hl
      }
      styledRow += ch
    }
    if (inHighlight) styledRow += '\x1b[27m'
    if (!nextWrapped) styledRow = styledRow.trimEnd()
    if (line.isWrapped && logicalLines.length > 0) {
      logicalLines[logicalLines.length - 1] += text
      styledLines[styledLines.length - 1] += styledRow
    } else {
      logicalLines.push(text)
      styledLines.push(styledRow)
    }
  }
  return parseTerminalPromptLines(logicalLines, styledLines)
}

export class TerminalPromptDisplay {
  private shown?: TerminalInteractivePrompt
  private active = false
  private timer?: ReturnType<typeof setTimeout>
  private candidate?: string

  constructor(private change: (prompt: TerminalInteractivePrompt | undefined, active: boolean) => void) {}

  private cancel() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.candidate = undefined
  }

  private show(prompt: TerminalInteractivePrompt | undefined, active: boolean) {
    if (this.shown?.signature === prompt?.signature && this.active === active) return
    this.shown = prompt
    this.active = active
    this.change(prompt, active)
  }

  reset() {
    this.cancel()
    this.show(undefined, false)
  }

  sample(next: TerminalInteractivePrompt | undefined, phase: LocalTerminalInput['phase']) {
    if (next && next.id === this.shown?.id) {
      this.cancel()
      this.show(next, true)
      return
    }
    this.show(this.shown, false)
    if (!next && !this.shown) { this.cancel(); return }
    const native = phase === 'idle' || phase === 'draft' || phase === 'busy'
    const candidate = next?.signature ?? (native ? 'native-input' : 'incomplete')
    if (this.candidate === candidate) return
    this.cancel()
    this.candidate = candidate
    // A partial redraw is not a dismissal; bound the hold if the CLI never paints a recognizable screen again.
    this.timer = setTimeout(() => { this.cancel(); this.show(next, !!next) }, next ? 120 : native ? 200 : 2500)
  }
}

function navigationSteps(from: number, to: number): KeystrokeStep[] {
  const delta = to - from
  if (delta === 0) return []
  const key = delta > 0 ? '\x1b[B' : '\x1b[A'
  return Array.from({ length: Math.abs(delta) }, () => ({ data: key, delayMs: 22 }))
}

function stepOffFreeText(prompt: TerminalInteractivePrompt): KeystrokeStep[] {
  const cur = prompt.options[prompt.selectedIndex]
  if (!cur?.freeText) return []
  let safe: TerminalPromptOption | undefined
  let bestDist = Infinity
  for (const opt of prompt.options) {
    if (opt.freeText) continue
    const dist = Math.abs(opt.index - prompt.selectedIndex)
    if (dist < bestDist) {
      bestDist = dist
      safe = opt
    }
  }
  if (!safe) return []
  return navigationSteps(prompt.selectedIndex, safe.index)
}

/**
 * 生成发往远端 PTY 的精准按键序列，带步间延时防 Ink TUI 丢键。
 */
export function buildPromptKeystrokes(prompt: TerminalInteractivePrompt, action: PromptAction): KeystrokeStep[] {
  if (prompt.kind === 'confirm') {
    if (action.type === 'cancel' || action.type === 'skip') return [{ data: 'n', delayMs: 0 }, { data: '\r', delayMs: 25 }]
    if (action.type === 'select') {
      const answer = action.index === 0 ? 'y' : 'n'
      return [{ data: answer, delayMs: 0 }, { data: '\r', delayMs: 25 }]
    }
    return []
  }

  if (action.type === 'cancel') {
    return [{ data: '\x1b', delayMs: 0 }]
  }

  if (action.type === 'skip') {
    const tabs = prompt.tabs
    const activeIdx = prompt.activeTabIndex ?? (tabs ? tabs.findIndex(t => t.active) : -1)
    if (tabs && tabs.length > 1 && activeIdx >= 0 && activeIdx < tabs.length - 1 && !prompt.isSubmitTab) {
      return buildPromptKeystrokes(prompt, { type: 'nextTab' })
    }
    return [{ data: '\x1b', delayMs: 0 }]
  }

  if (action.type === 'prevTab') {
    const off = stepOffFreeText(prompt)
    return [...off, { data: '\x1b[D', delayMs: off.length > 0 ? 45 : 0 }]
  }

  if (action.type === 'nextTab') {
    const off = stepOffFreeText(prompt)
    return [...off, { data: '\x1b[C', delayMs: off.length > 0 ? 45 : 0 }]
  }

  if (action.type === 'gotoTab') {
    const tabs = prompt.tabs
    if (!tabs || action.index < 0 || action.index >= tabs.length) return []
    const from = prompt.activeTabIndex ?? tabs.findIndex(t => t.active)
    if (from < 0 || from === action.index) return []
    const off = stepOffFreeText(prompt)
    const key = action.index > from ? '\x1b[C' : '\x1b[D'
    const steps: KeystrokeStep[] = [...off]
    for (let i = 0; i < Math.abs(action.index - from); i++) {
      steps.push({ data: key, delayMs: steps.length > 0 ? 45 : 0 })
    }
    return steps
  }

  if (action.type === 'select') {
    if (action.index < 0 || action.index >= prompt.options.length) return []
    const steps = navigationSteps(prompt.selectedIndex, action.index)
    steps.push({ data: '\r', delayMs: steps.length > 0 ? 45 : 0 })
    return steps
  }

  if (action.type === 'toggle') {
    if (action.index < 0 || action.index >= prompt.options.length) return []
    const steps = navigationSteps(prompt.selectedIndex, action.index)
    steps.push({ data: ' ', delayMs: steps.length > 0 ? 35 : 0 })
    return steps
  }

  if (action.type === 'submit') {
    const explicit = action.index !== undefined && action.index >= 0 && action.index < prompt.options.length
      ? prompt.options[action.index]
      : undefined
    const submitOpt = explicit ?? prompt.options.find(o => o.isSubmit)
    if (prompt.isSubmitTab && !submitOpt?.isSubmit && !prompt.multiSelect) return []
    if (submitOpt) {
      const steps = navigationSteps(prompt.selectedIndex, submitOpt.index)
      steps.push({ data: '\r', delayMs: steps.length > 0 ? 45 : 0 })
      return steps
    }
    return [{ data: '\r', delayMs: 0 }]
  }

  if (action.type === 'text') {
    const cleaned = action.text.replace(/\r?\n+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim()
    if (!cleaned || action.index < 0 || action.index >= prompt.options.length) return []
    const steps = navigationSteps(prompt.selectedIndex, action.index)
    steps.push({ data: cleaned, delayMs: steps.length > 0 ? 55 : 0 })
    steps.push({ data: '\r', delayMs: 45 })
    return steps
  }

  return []
}

function matchesTextEcho(original: TerminalInteractivePrompt, live: TerminalInteractivePrompt, index: number, text: string) {
  const field = original.options[index], echo = live.options[index]
  if (!field?.freeText || !echo?.selected || echo.label !== text) return false
  const options = live.options.slice()
  options[index] = { ...echo, label: field.label, freeText: true, isSubmit: field.isSubmit }
  return buildIds(live.kind, live.title, live.tabs, options, live.contextLines, live.selectedIndex).id === original.id
}

export async function dispatchPromptAction(
  prompt: TerminalInteractivePrompt, action: PromptAction,
  active: () => boolean, read: () => TerminalInteractivePrompt | undefined, write: (data: string) => Promise<boolean>,
) {
  if (!active() || read()?.signature !== prompt.signature) throw Error('stale prompt')
  const steps = buildPromptKeystrokes(prompt, action)
  if (!steps.length) throw Error('invalid prompt action')
  const tab = prompt.activeTabIndex ?? -1
  let expectedTab = tab, expectedOption = prompt.selectedIndex, echo: string | undefined
  const tabs = (p: TerminalInteractivePrompt) => JSON.stringify(p.tabs?.map(t => [t.label, t.done]))
  await dispatchPromptKeystrokes(steps, async data => {
    const deadline = Date.now() + 2000
    for (;;) {
      if (!active()) throw Error('stale connection')
      const live = read()
      if (live) {
        if (expectedTab !== tab) {
          if (action.type !== 'gotoTab' || live.kind !== 'question' || tabs(live) !== tabs(prompt)) throw Error('unexpected questionnaire')
          if (live.activeTabIndex === expectedTab) break
          if (live.activeTabIndex !== expectedTab - Math.sign(action.index - tab)) throw Error('unexpected tab')
        } else {
          const same = live.id === prompt.id || (echo !== undefined && action.type === 'text' && matchesTextEcho(prompt, live, action.index, echo))
          if (!same || JSON.stringify(live.contextLines) !== JSON.stringify(prompt.contextLines)) throw Error('unexpected prompt')
          if (live.selectedIndex === expectedOption) break
        }
      }
      if (Date.now() >= deadline) throw Error('prompt did not redraw')
      await new Promise<void>(resolve => setTimeout(resolve, 24))
    }
    if (!await write(data)) throw Error('stale connection')
    if (data === '\x1b[B') expectedOption++
    else if (data === '\x1b[A') expectedOption--
    else if (data === '\x1b[C') expectedTab++
    else if (data === '\x1b[D') expectedTab--
    else if (action.type === 'text') echo = data
  })
}

export async function dispatchPromptKeystrokes(
  steps: readonly KeystrokeStep[],
  write: (data: string) => void | Promise<void>,
): Promise<void> {
  for (const step of steps) {
    if (step.delayMs > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, step.delayMs))
    }
    await write(step.data)
  }
}
