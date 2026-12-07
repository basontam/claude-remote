// 统一 Diff / Patch 解析、行号追踪、词级行内差异高亮及单栏/分栏数据构建（纯函数，无 DOM 依赖）

export type DiffRowKind = 'meta' | 'hunk' | 'ctx' | 'del' | 'add'

export interface InlineSegment {
  text: string
  changed: boolean
}

export interface DiffRow {
  kind: DiffRowKind
  oldLine?: number
  newLine?: number
  prefix: string
  text: string
  segments?: InlineSegment[]
}

export interface SplitDiffRow {
  kind: 'meta' | 'hunk' | 'pair'
  meta?: DiffRow
  left?: DiffRow
  right?: DiffRow
}

export interface ParsedDiff {
  rows: DiffRow[]
  added: number
  removed: number
  hasLineNumbers: boolean
}

const HUNK_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/
const MAX_INLINE_DIFF_LEN = 600
const MAX_INLINE_TOKENS = 140

function tokenizeForInlineDiff(text: string): string[] {
  // 按标识符/汉字/空白/标点切分，保证代码与中文均有自然的词级高亮粒度
  return text.match(/[A-Za-z0-9_]+|[\u4e00-\u9fff]|\s+|[^\sA-Za-z0-9_\u4e00-\u9fff]/g) ?? []
}

function mergeSegments(segs: InlineSegment[]): InlineSegment[] {
  const out: InlineSegment[] = []
  for (const seg of segs) {
    if (!seg.text) continue
    const prev = out[out.length - 1]
    if (prev && prev.changed === seg.changed) {
      prev.text += seg.text
    } else {
      out.push({ text: seg.text, changed: seg.changed })
    }
  }
  return out
}

export function computeInlineDiff(oldText: string, newText: string): {
  oldSegments: InlineSegment[]
  newSegments: InlineSegment[]
} {
  if (oldText === newText) {
    return {
      oldSegments: oldText ? [{ text: oldText, changed: false }] : [],
      newSegments: newText ? [{ text: newText, changed: false }] : [],
    }
  }
  if (!oldText || !newText || oldText.length > MAX_INLINE_DIFF_LEN || newText.length > MAX_INLINE_DIFF_LEN) {
    return {
      oldSegments: oldText ? [{ text: oldText, changed: true }] : [],
      newSegments: newText ? [{ text: newText, changed: true }] : [],
    }
  }

  const a = tokenizeForInlineDiff(oldText)
  const b = tokenizeForInlineDiff(newText)

  // 先剥离公共前后缀，大幅缩小 LCS 矩阵尺寸
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }

  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  const prefixText = a.slice(0, start).join('')
  const suffixText = a.slice(endA).join('')

  if (midA.length === 0 || midB.length === 0 || midA.length > MAX_INLINE_TOKENS || midB.length > MAX_INLINE_TOKENS) {
    return {
      oldSegments: mergeSegments([
        { text: prefixText, changed: false },
        { text: midA.join(''), changed: true },
        { text: suffixText, changed: false },
      ]),
      newSegments: mergeSegments([
        { text: prefixText, changed: false },
        { text: midB.join(''), changed: true },
        { text: suffixText, changed: false },
      ]),
    }
  }

  // 标准 DP LCS，尺寸受 MAX_INLINE_TOKENS 限制（<= 140x140）
  const m = midA.length
  const n = midB.length
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1))
  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i]
    const nextRow = dp[i + 1]
    for (let j = n - 1; j >= 0; j--) {
      if (midA[i] === midB[j]) row[j] = nextRow[j + 1] + 1
      else row[j] = nextRow[j] >= row[j + 1] ? nextRow[j] : row[j + 1]
    }
  }

  const oldMid: InlineSegment[] = []
  const newMid: InlineSegment[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      oldMid.push({ text: midA[i], changed: false })
      newMid.push({ text: midB[j], changed: false })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      oldMid.push({ text: midA[i], changed: true })
      i++
    } else {
      newMid.push({ text: midB[j], changed: true })
      j++
    }
  }
  while (i < m) oldMid.push({ text: midA[i++], changed: true })
  while (j < n) newMid.push({ text: midB[j++], changed: true })

  return {
    oldSegments: mergeSegments([
      { text: prefixText, changed: false },
      ...oldMid,
      { text: suffixText, changed: false },
    ]),
    newSegments: mergeSegments([
      { text: prefixText, changed: false },
      ...newMid,
      { text: suffixText, changed: false },
    ]),
  }
}

function isMetaLine(line: string): boolean {
  return (
    line.startsWith('diff --git ') ||
    line.startsWith('index ') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ') ||
    line.startsWith('new file mode ') ||
    line.startsWith('deleted file mode ') ||
    line.startsWith('old mode ') ||
    line.startsWith('new mode ') ||
    line.startsWith('rename from ') ||
    line.startsWith('rename to ') ||
    line.startsWith('similarity index ') ||
    line.startsWith('Binary files ') ||
    line === '\\ No newline at end of file'
  )
}

export function parseDiff(raw: string): ParsedDiff {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const hasExplicitHunk = lines.some(line => HUNK_RE.test(line))
  const rows: DiffRow[] = []
  let oldNum = hasExplicitHunk ? 0 : 1
  let newNum = hasExplicitHunk ? 0 : 1
  let inHunk = !hasExplicitHunk
  let added = 0
  let removed = 0

  for (const line of lines) {
    const hunkMatch = HUNK_RE.exec(line)
    if (hunkMatch) {
      oldNum = parseInt(hunkMatch[1], 10)
      newNum = parseInt(hunkMatch[2], 10)
      inHunk = true
      rows.push({ kind: 'hunk', prefix: '', text: line })
      continue
    }

    if (isMetaLine(line)) {
      if (line.startsWith('diff --git ')) inHunk = false
      rows.push({ kind: 'meta', prefix: '', text: line })
      continue
    }

    if (line.startsWith('+')) {
      added++
      rows.push({
        kind: 'add',
        newLine: inHunk ? newNum++ : undefined,
        prefix: '+',
        text: line.slice(1),
      })
      continue
    }

    if (line.startsWith('-')) {
      removed++
      rows.push({
        kind: 'del',
        oldLine: inHunk ? oldNum++ : undefined,
        prefix: '-',
        text: line.slice(1),
      })
      continue
    }

    const text = line.startsWith(' ') ? line.slice(1) : line
    rows.push({
      kind: 'ctx',
      oldLine: inHunk ? oldNum++ : undefined,
      newLine: inHunk ? newNum++ : undefined,
      prefix: ' ',
      text,
    })
  }

  // 为相邻的 del + add 连续块计算词级行内差异高亮
  let idx = 0
  while (idx < rows.length) {
    if (rows[idx].kind !== 'del') {
      idx++
      continue
    }
    const delStart = idx
    while (idx < rows.length && rows[idx].kind === 'del') idx++
    const delEnd = idx
    const addStart = idx
    while (idx < rows.length && rows[idx].kind === 'add') idx++
    const addEnd = idx

    const pairs = Math.min(delEnd - delStart, addEnd - addStart)
    for (let k = 0; k < pairs; k++) {
      const d = rows[delStart + k]
      const a = rows[addStart + k]
      const { oldSegments, newSegments } = computeInlineDiff(d.text, a.text)
      d.segments = oldSegments
      a.segments = newSegments
    }
  }

  const hasLineNumbers = rows.some(r => r.oldLine != null || r.newLine != null)
  return { rows, added, removed, hasLineNumbers }
}

export function buildSplitRows(rows: DiffRow[]): SplitDiffRow[] {
  const split: SplitDiffRow[] = []
  let i = 0
  while (i < rows.length) {
    const row = rows[i]
    if (row.kind === 'meta' || row.kind === 'hunk') {
      split.push({ kind: row.kind, meta: row })
      i++
      continue
    }
    if (row.kind === 'ctx') {
      split.push({ kind: 'pair', left: row, right: row })
      i++
      continue
    }
    const dels: DiffRow[] = []
    const adds: DiffRow[] = []
    while (i < rows.length && rows[i].kind === 'del') dels.push(rows[i++])
    while (i < rows.length && rows[i].kind === 'add') adds.push(rows[i++])
    const count = Math.max(dels.length, adds.length)
    for (let k = 0; k < count; k++) {
      split.push({ kind: 'pair', left: dels[k], right: adds[k] })
    }
  }
  return split
}
