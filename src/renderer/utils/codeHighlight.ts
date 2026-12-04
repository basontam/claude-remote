export type HighlightKind =
  | 'plain'
  | 'comment'
  | 'string'
  | 'keyword'
  | 'number'
  | 'type'
  | 'fn'
  | 'key'
  | 'diff-add'
  | 'diff-del'
  | 'diff-meta'

export interface HighlightToken {
  kind: HighlightKind
  text: string
}

export interface HighlightLimits {
  maxBytes?: number
  maxLines?: number
}

export interface MarkdownHeading {
  level: number
  text: string
  id: string
}

const MAX_HIGHLIGHT_BYTES = 24 * 1024
const MAX_HIGHLIGHT_LINES = 600
const EDITOR_MAX_HIGHLIGHT_BYTES = 256 * 1024
const EDITOR_MAX_HIGHLIGHT_LINES = 5000

const ALIASES: Record<string, string> = {
  js: 'js', javascript: 'js', mjs: 'js', cjs: 'js', jsx: 'js',
  ts: 'ts', typescript: 'ts', tsx: 'ts', mts: 'ts', cts: 'ts',
  py: 'py', python: 'py', python3: 'py', pyw: 'py',
  sh: 'sh', bash: 'sh', zsh: 'sh', shell: 'sh', powershell: 'sh', ps1: 'sh', bat: 'sh', cmd: 'sh',
  json: 'json', jsonc: 'json', json5: 'json',
  yaml: 'yaml', yml: 'yaml',
  toml: 'ini', ini: 'ini', cfg: 'ini', conf: 'ini', env: 'ini', properties: 'ini',
  css: 'css', scss: 'css', less: 'css', sass: 'css',
  html: 'html', htm: 'html', xml: 'html', svg: 'html', vue: 'html', svelte: 'html',
  md: 'md', markdown: 'md', mdx: 'md', mdown: 'md', mkd: 'md',
  cs: 'c', csharp: 'c', java: 'c', go: 'c', rust: 'c', rs: 'c', c: 'c', cpp: 'c', cc: 'c', cxx: 'c',
  h: 'c', hpp: 'c', kt: 'c', kotlin: 'c', swift: 'c', dart: 'c', php: 'c', rb: 'py', ruby: 'py',
  graphql: 'ts', gql: 'ts', prisma: 'ts',
  sql: 'sql',
  diff: 'diff', patch: 'diff',
  dockerfile: 'sh', makefile: 'sh',
}

const EXTENSION_LABELS: Record<string, string> = {
  ts: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript', tsx: 'TSX',
  js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', jsx: 'JSX',
  py: 'Python', pyw: 'Python', rs: 'Rust', go: 'Go', java: 'Java', kt: 'Kotlin',
  json: 'JSON', jsonc: 'JSONC', yaml: 'YAML', yml: 'YAML', toml: 'TOML', ini: 'INI',
  cfg: 'Config', conf: 'Config', env: 'Env', xml: 'XML',
  md: 'Markdown', markdown: 'Markdown', mdx: 'MDX', mdown: 'Markdown', mkd: 'Markdown',
  html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'SCSS', less: 'LESS',
  sh: 'Shell', bash: 'Bash', zsh: 'Zsh', ps1: 'PowerShell', bat: 'Batch', cmd: 'Batch',
  c: 'C', cpp: 'C++', cc: 'C++', cxx: 'C++', h: 'C/C++ Header', hpp: 'C++ Header', cs: 'C#',
  rb: 'Ruby', php: 'PHP', swift: 'Swift', dart: 'Dart',
  sql: 'SQL', vue: 'Vue', svelte: 'Svelte', graphql: 'GraphQL', gql: 'GraphQL',
  diff: 'Diff', patch: 'Patch', log: 'Log', txt: '纯文本',
}

const SPECIAL_FILENAMES: Record<string, { lang: string; label: string }> = {
  dockerfile: { lang: 'dockerfile', label: 'Dockerfile' },
  makefile: { lang: 'makefile', label: 'Makefile' },
  '.gitignore': { lang: 'sh', label: 'Git Ignore' },
  '.env': { lang: 'ini', label: 'Env' },
  '.bashrc': { lang: 'sh', label: 'Bash' },
  '.zshrc': { lang: 'sh', label: 'Zsh' },
}

export function languageIdForPath(filePath: string): string {
  if (!filePath) return ''
  const name = filePath.split(/[\\/]/).pop() || ''
  const lower = name.toLowerCase()
  if (SPECIAL_FILENAMES[lower]) return SPECIAL_FILENAMES[lower].lang
  if (lower.startsWith('.env.')) return 'ini'
  const dot = lower.lastIndexOf('.')
  if (dot <= 0 || dot === lower.length - 1) return ''
  return lower.slice(dot + 1)
}

export function languageLabelForPath(filePath: string): string {
  if (!filePath) return '纯文本'
  const name = filePath.split(/[\\/]/).pop() || ''
  const lower = name.toLowerCase()
  if (SPECIAL_FILENAMES[lower]) return SPECIAL_FILENAMES[lower].label
  if (lower.startsWith('.env.')) return 'Env'
  const ext = languageIdForPath(filePath)
  return EXTENSION_LABELS[ext] || (ext ? ext.toUpperCase() : '纯文本')
}

export function isMarkdownPath(filePath: string): boolean {
  const ext = languageIdForPath(filePath)
  return ext === 'md' || ext === 'markdown' || ext === 'mdx' || ext === 'mdown' || ext === 'mkd'
}

const KEYWORDS: Record<string, Set<string>> = {
  js: new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete',
    'do', 'else', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'import',
    'in', 'instanceof', 'let', 'new', 'null', 'of', 'return', 'static', 'super', 'switch', 'this',
    'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while', 'yield',
  ]),
  ts: new Set([
    'abstract', 'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
    'declare', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally',
    'for', 'from', 'function', 'if', 'implements', 'import', 'in', 'infer', 'instanceof', 'interface',
    'is', 'keyof', 'let', 'namespace', 'new', 'null', 'of', 'override', 'private', 'protected',
    'public', 'readonly', 'return', 'satisfies', 'static', 'super', 'switch', 'this', 'throw',
    'true', 'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while', 'yield',
  ]),
  py: new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif',
    'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is',
    'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try', 'while',
    'with', 'yield', 'end', 'module', 'require', 'puts', 'nil',
  ]),
  sh: new Set([
    'case', 'do', 'done', 'elif', 'else', 'esac', 'export', 'fi', 'for', 'function', 'if', 'in',
    'local', 'readonly', 'return', 'set', 'shift', 'then', 'trap', 'unset', 'until', 'while',
    'true', 'false', 'sudo', 'exec', 'FROM', 'RUN', 'COPY', 'ADD', 'ENV', 'WORKDIR', 'CMD', 'ENTRYPOINT',
    'EXPOSE', 'ARG', 'LABEL', 'USER',
  ]),
  c: new Set([
    'async', 'await', 'bool', 'break', 'case', 'catch', 'char', 'class', 'const', 'continue',
    'default', 'defer', 'do', 'double', 'else', 'enum', 'extern', 'false', 'finally', 'float',
    'fn', 'for', 'func', 'go', 'if', 'impl', 'import', 'in', 'int', 'interface', 'internal', 'let',
    'long', 'loop', 'map', 'match', 'mod', 'mut', 'namespace', 'new', 'nil', 'null', 'override',
    'package', 'private', 'protected', 'pub', 'public', 'range', 'readonly', 'record', 'ref',
    'return', 'sealed', 'select', 'short', 'sizeof', 'static', 'string', 'struct', 'switch',
    'this', 'throw', 'trait', 'true', 'try', 'type', 'typeof', 'unsafe', 'use', 'using', 'var',
    'virtual', 'void', 'where', 'while',
  ]),
  sql: new Set([
    'select', 'from', 'where', 'join', 'left', 'right', 'inner', 'outer', 'on', 'group', 'by',
    'order', 'having', 'limit', 'offset', 'insert', 'into', 'values', 'update', 'set', 'delete',
    'create', 'table', 'index', 'alter', 'drop', 'as', 'and', 'or', 'not', 'in', 'is', 'null',
    'distinct', 'union', 'all', 'case', 'when', 'then', 'else', 'end', 'with', 'asc', 'desc',
  ]),
  css: new Set(['@media', '@keyframes', '@container', '@import', '@supports', 'important', 'from', 'to']),
}

function pushToken(out: HighlightToken[], kind: HighlightKind, text: string): void {
  if (!text) return
  const prev = out[out.length - 1]
  if (prev && prev.kind === kind) prev.text += text
  else out.push({ kind, text })
}

function highlightDiff(code: string): HighlightToken[] {
  const out: HighlightToken[] = []
  const lines = code.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] + (i < lines.length - 1 ? '\n' : '')
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@') || line.startsWith('diff ')) {
      pushToken(out, 'diff-meta', line)
    } else if (line.startsWith('+')) {
      pushToken(out, 'diff-add', line)
    } else if (line.startsWith('-')) {
      pushToken(out, 'diff-del', line)
    } else {
      pushToken(out, 'plain', line)
    }
  }
  return out
}

function highlightJson(code: string): HighlightToken[] {
  const out: HighlightToken[] = []
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\/\/[^\n]*/g
  let last = 0
  for (const m of code.matchAll(re)) {
    const idx = m.index!
    if (idx > last) pushToken(out, 'plain', code.slice(last, idx))
    const raw = m[0]
    if (raw.startsWith('//')) {
      pushToken(out, 'comment', raw)
    } else if (m[1]) {
      pushToken(out, m[2] ? 'key' : 'string', m[1])
      if (m[2]) pushToken(out, 'plain', m[2])
    } else if (/^(?:true|false|null)$/.test(raw)) {
      pushToken(out, 'keyword', raw)
    } else {
      pushToken(out, 'number', raw)
    }
    last = idx + raw.length
  }
  if (last < code.length) pushToken(out, 'plain', code.slice(last))
  return out
}

function highlightYaml(code: string): HighlightToken[] {
  const out: HighlightToken[] = []
  const lines = code.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const nl = i < lines.length - 1 ? '\n' : ''
    const commentOnly = /^(\s*)(#.*)$/.exec(line)
    if (commentOnly) {
      pushToken(out, 'plain', commentOnly[1])
      pushToken(out, 'comment', commentOnly[2] + nl)
      continue
    }
    const kv = /^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(:)(\s*)(.*)$/.exec(line)
    if (kv) {
      pushToken(out, 'plain', kv[1])
      pushToken(out, 'key', kv[2])
      pushToken(out, 'plain', kv[3] + kv[4])
      const val = kv[5]
      if (/^(?:true|false|null|~)$/i.test(val)) pushToken(out, 'keyword', val + nl)
      else if (/^-?\d+(?:\.\d+)?$/.test(val)) pushToken(out, 'number', val + nl)
      else if (/^["'].*["']$/.test(val)) pushToken(out, 'string', val + nl)
      else pushToken(out, 'plain', val + nl)
    } else {
      pushToken(out, 'plain', line + nl)
    }
  }
  return out
}

function highlightIni(code: string): HighlightToken[] {
  const out: HighlightToken[] = []
  const lines = code.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const nl = i < lines.length - 1 ? '\n' : ''
    if (/^\s*[#;]/.test(line)) {
      pushToken(out, 'comment', line + nl)
    } else if (/^\s*\[[^\]]+\]\s*$/.test(line)) {
      pushToken(out, 'keyword', line + nl)
    } else {
      const kv = /^(\s*)([A-Za-z0-9_.-]+)(\s*=\s*)(.*)$/.exec(line)
      if (kv) {
        pushToken(out, 'plain', kv[1])
        pushToken(out, 'key', kv[2])
        pushToken(out, 'plain', kv[3])
        const val = kv[4]
        if (/^(?:true|false)$/i.test(val.trim())) pushToken(out, 'keyword', val + nl)
        else if (/^-?\d+(?:\.\d+)?$/.test(val.trim())) pushToken(out, 'number', val + nl)
        else if (/^["'].*["']$/.test(val.trim())) pushToken(out, 'string', val + nl)
        else pushToken(out, 'plain', val + nl)
      } else {
        pushToken(out, 'plain', line + nl)
      }
    }
  }
  return out
}

function highlightMarkdown(code: string): HighlightToken[] {
  const out: HighlightToken[] = []
  const lines = code.split('\n')
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const nl = i < lines.length - 1 ? '\n' : ''
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence
      pushToken(out, 'comment', line + nl)
      continue
    }
    if (inFence) {
      pushToken(out, 'string', line + nl)
      continue
    }
    if (/^\s*#{1,6}\s+/.test(line)) {
      pushToken(out, 'keyword', line + nl)
      continue
    }
    if (/^\s*>/.test(line)) {
      pushToken(out, 'comment', line + nl)
      continue
    }
    const re = /`[^`\n]+`|\[[^\]]+\]\([^)]+\)|\*\*[^*\n]+\*\*|^\s*(?:[-*+]|\d+\.)\s+/g
    let last = 0
    for (const m of line.matchAll(re)) {
      const idx = m.index!
      if (idx > last) pushToken(out, 'plain', line.slice(last, idx))
      const raw = m[0]
      if (raw.startsWith('`')) pushToken(out, 'string', raw)
      else if (raw.startsWith('[')) pushToken(out, 'fn', raw)
      else if (raw.startsWith('**')) pushToken(out, 'type', raw)
      else pushToken(out, 'keyword', raw)
      last = idx + raw.length
    }
    pushToken(out, 'plain', line.slice(last) + nl)
  }
  return out
}

function highlightCss(code: string): HighlightToken[] {
  const out: HighlightToken[] = []
  const re = /\/\*[\s\S]*?\*\/|@[A-Za-z-]+|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#[0-9a-fA-F]{3,8}\b|--[A-Za-z0-9_-]+|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|s|ms|fr|ch|cqi|cqw)?\b|([a-zA-Z-]+)(?=\s*:)/g
  let last = 0
  for (const m of code.matchAll(re)) {
    const idx = m.index!
    if (idx > last) pushToken(out, 'plain', code.slice(last, idx))
    const raw = m[0]
    if (raw.startsWith('/*')) pushToken(out, 'comment', raw)
    else if (raw.startsWith('@')) pushToken(out, 'keyword', raw)
    else if (raw.startsWith('"') || raw.startsWith("'")) pushToken(out, 'string', raw)
    else if (raw.startsWith('#') || /^\d/.test(raw)) pushToken(out, 'number', raw)
    else if (raw.startsWith('--') || m[1]) pushToken(out, 'key', raw)
    else pushToken(out, 'plain', raw)
    last = idx + raw.length
  }
  if (last < code.length) pushToken(out, 'plain', code.slice(last))
  return out
}

function highlightHtml(code: string): HighlightToken[] {
  const out: HighlightToken[] = []
  const re = /<!--[\s\S]*?-->|<\/?[A-Za-z][\w:-]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g
  let last = 0
  for (const m of code.matchAll(re)) {
    const idx = m.index!
    if (idx > last) pushToken(out, 'plain', code.slice(last, idx))
    const raw = m[0]
    if (raw.startsWith('<!--')) pushToken(out, 'comment', raw)
    else if (raw.startsWith('<')) pushToken(out, 'keyword', raw)
    else pushToken(out, 'string', raw)
    last = idx + raw.length
  }
  if (last < code.length) pushToken(out, 'plain', code.slice(last))
  return out
}

function highlightGeneric(code: string, lang: string): HighlightToken[] {
  const out: HighlightToken[] = []
  const keywords = KEYWORDS[lang] || KEYWORDS.ts
  const hashComment = lang === 'py' || lang === 'sh'
  const sqlComment = lang === 'sql'
  const pattern = hashComment
    ? /#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b/g
    : sqlComment
      ? /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_]\w*\b/g
      : /\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b|@[A-Za-z_-]+|\b[A-Za-z_]\w*\b/g

  let last = 0
  for (const m of code.matchAll(pattern)) {
    const idx = m.index!
    if (idx > last) pushToken(out, 'plain', code.slice(last, idx))
    const raw = m[0]
    if (
      raw.startsWith('//') ||
      raw.startsWith('/*') ||
      (hashComment && raw.startsWith('#')) ||
      (sqlComment && raw.startsWith('--'))
    ) {
      pushToken(out, 'comment', raw)
    } else if (raw.startsWith('"') || raw.startsWith("'") || raw.startsWith('`')) {
      pushToken(out, 'string', raw)
    } else if (/^(?:0x[0-9a-fA-F]+|\d)/.test(raw)) {
      pushToken(out, 'number', raw)
    } else if (keywords.has(lang === 'sql' ? raw.toLowerCase() : raw)) {
      pushToken(out, 'keyword', raw)
    } else if (code[idx + raw.length] === '(') {
      pushToken(out, 'fn', raw)
    } else if (/^[A-Z][A-Za-z0-9_]*$/.test(raw) && raw.length > 1) {
      pushToken(out, 'type', raw)
    } else {
      pushToken(out, 'plain', raw)
    }
    last = idx + raw.length
  }
  if (last < code.length) pushToken(out, 'plain', code.slice(last))
  return out
}

function tokenizeByLang(code: string, normalized: string): HighlightToken[] {
  if (normalized === 'diff') return highlightDiff(code)
  if (normalized === 'json') return highlightJson(code)
  if (normalized === 'yaml') return highlightYaml(code)
  if (normalized === 'ini') return highlightIni(code)
  if (normalized === 'md') return highlightMarkdown(code)
  if (normalized === 'css') return highlightCss(code)
  if (normalized === 'html') return highlightHtml(code)
  return highlightGeneric(code, normalized)
}

/**
 * 零外部重依赖轻量词法高亮器：返回结构化 Token（由 React 渲染 <span>，杜绝 XSS）。
 * 超大代码块（默认 >24 KiB 或 >600 行）自动降级为纯文本保证滚动流畅。
 */
export function highlightCode(code: string, rawLang?: string, limits?: HighlightLimits): HighlightToken[] {
  if (!code) return []
  const maxBytes = limits?.maxBytes ?? MAX_HIGHLIGHT_BYTES
  const maxLines = limits?.maxLines ?? MAX_HIGHLIGHT_LINES
  const normalized = ALIASES[(rawLang || '').trim().toLowerCase()]
  if (!normalized || code.length > maxBytes) {
    return [{ kind: 'plain', text: code }]
  }
  let lines = 1
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10 && ++lines > maxLines) {
      return [{ kind: 'plain', text: code }]
    }
  }
  return tokenizeByLang(code, normalized)
}

/**
 * 面向只读代码编辑器视图的按行词法高亮：
 * 将跨行注释/多行字符串等 Token 按换行拆分为每行独立的 HighlightToken[]，支持最高 256 KiB / 5000 行。
 */
export function highlightCodeLines(code: string, rawLang?: string, limits?: HighlightLimits): HighlightToken[][] {
  if (!code) return [[]]
  const normalized = code.replace(/\r\n?/g, '\n')
  const tokens = highlightCode(normalized, rawLang, {
    maxBytes: limits?.maxBytes ?? EDITOR_MAX_HIGHLIGHT_BYTES,
    maxLines: limits?.maxLines ?? EDITOR_MAX_HIGHLIGHT_LINES,
  })
  const result: HighlightToken[][] = [[]]
  for (const tok of tokens) {
    if (!tok.text.includes('\n')) {
      if (tok.text) result[result.length - 1].push(tok)
      continue
    }
    const parts = tok.text.split('\n')
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) result.push([])
      if (parts[i]) result[result.length - 1].push({ kind: tok.kind, text: parts[i] })
    }
  }
  return result
}

export function headingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()<>]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || 'section'
}

/** 提取 Markdown 文档标题用于目录大纲（忽略围栏代码块内的 # 注释）。 */
export function extractMarkdownHeadings(markdown: string): MarkdownHeading[] {
  const headings: MarkdownHeading[] = []
  const counts = new Map<string, number>()
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  let fenceChar = ''
  for (const line of lines) {
    const fence = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fence) {
      const ch = fence[1][0]
      if (!fenceChar) fenceChar = ch
      else if (fenceChar === ch) fenceChar = ''
      continue
    }
    if (fenceChar) continue
    const match = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (!match) continue
    const level = match[1].length
    const text = match[2]
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[`*_~]/g, '')
      .trim()
    if (!text) continue
    const base = headingSlug(text)
    const seen = counts.get(base) || 0
    counts.set(base, seen + 1)
    headings.push({ level, text, id: seen === 0 ? base : `${base}-${seen}` })
  }
  return headings
}

/** 将预览文档中的相对链接解析为工作区内安全的 POSIX 相对路径（拒绝越界 .. 或外部协议）。 */
export function resolveRelativePreviewPath(
  currentFilePath: string,
  href: string,
): { path: string; line?: number } | undefined {
  const cleaned = href.trim().replace(/[?#].*$/, '')
  if (!cleaned || /^[a-z][\w+.-]*:/i.test(cleaned) || cleaned.startsWith('//') || cleaned.startsWith('/')) {
    return undefined
  }
  const lineMatch = /^(.*?):([1-9]\d*)$/.exec(cleaned)
  const rawPath = lineMatch ? lineMatch[1] : cleaned
  const line = lineMatch ? Number(lineMatch[2]) : undefined
  if (!rawPath) return undefined
  const baseParts = currentFilePath.replace(/\\/g, '/').split('/').filter(Boolean)
  baseParts.pop()
  const stack = [...baseParts]
  for (const seg of rawPath.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (stack.length === 0) return undefined
      stack.pop()
    } else {
      stack.push(seg)
    }
  }
  return stack.length ? { path: stack.join('/'), line } : undefined
}
