export interface RemoteSkillEntry {
  name: string
  command: string
  description: string
  source: 'project' | 'user' | 'plugin' | 'synced'
  plugin?: string
}

export interface RemoteCommandEntry {
  name: string
  command: string
  description: string
  source: 'project' | 'user' | 'plugin'
  plugin?: string
}

export interface RemoteCommandCatalog {
  skills: RemoteSkillEntry[]
  commands: RemoteCommandEntry[]
}

export type SlashBehavior = 'exec' | 'receipt' | 'control' | 'terminal' | 'guarded'
export type SlashCategory = 'common' | 'skill' | 'custom' | 'session' | 'terminal'

export interface SlashCommandEntry {
  command: string
  insert: string
  description: string
  behavior: SlashBehavior
  category: SlashCategory
  controlTarget?: 'model' | 'effort' | 'plan'
  badge?: string
  guardMessage?: string
  source?: string
}

export const SLASH_CATEGORY_LABELS: Record<SlashCategory, string> = {
  common: '常用命令',
  skill: '技能（Skills）',
  custom: '自定义命令',
  session: '会话与诊断',
  terminal: '终端交互',
}

export const SKILL_SOURCE_LABELS: Record<RemoteSkillEntry['source'], string> = {
  project: '项目技能',
  user: '用户技能',
  plugin: '插件技能',
  synced: '同步技能',
}

export const BUILTIN_SLASH_COMMANDS: readonly SlashCommandEntry[] = [
  // 常用命令
  { command: '/btw', insert: '/btw ', description: '旁问（不打断当前远端主任务）', behavior: 'exec', category: 'common', badge: '旁问' },
  { command: '/compact', insert: '/compact ', description: '压缩当前会话上下文（可附压缩焦点）', behavior: 'exec', category: 'common' },
  { command: '/clear', insert: '/clear', description: '清空当前对话历史', behavior: 'exec', category: 'common' },
  { command: '/cost', insert: '/cost', description: '查看当前会话费用与 Token 用量', behavior: 'receipt', category: 'common', badge: '回执' },
  { command: '/context', insert: '/context', description: '查看上下文窗口占用明细', behavior: 'receipt', category: 'common', badge: '回执' },
  { command: '/model', insert: '/model', description: '切换当前会话模型', behavior: 'control', category: 'common', controlTarget: 'model', badge: '控件' },
  { command: '/effort', insert: '/effort', description: '切换思考强度（低 / 中 / 高 / 极高 / 最高）', behavior: 'control', category: 'common', controlTarget: 'effort', badge: '控件' },
  { command: '/plan', insert: '/plan', description: '切换至计划模式（先规划再改动）', behavior: 'control', category: 'common', controlTarget: 'plan', badge: '控件' },

  // 会话与诊断
  { command: '/status', insert: '/status', description: '查看当前会话状态、版本与连接信息', behavior: 'receipt', category: 'session', badge: '回执' },
  { command: '/usage', insert: '/usage', description: '查看 5 小时 / 7 天账户额度使用情况', behavior: 'receipt', category: 'session', badge: '回执' },
  { command: '/doctor', insert: '/doctor', description: '检查远端 Claude Code 安装与运行健康度', behavior: 'receipt', category: 'session', badge: '回执' },
  { command: '/todos', insert: '/todos', description: '列出当前会话待办任务', behavior: 'receipt', category: 'session', badge: '回执' },
  { command: '/stats', insert: '/stats', description: '查看会话与工具使用统计', behavior: 'receipt', category: 'session', badge: '回执' },
  { command: '/release-notes', insert: '/release-notes', description: '查看当前版本更新日志', behavior: 'receipt', category: 'session', badge: '回执' },
  { command: '/review', insert: '/review ', description: '审查当前代码改动或 Pull Request', behavior: 'exec', category: 'session' },
  { command: '/security-review', insert: '/security-review ', description: '对当前分支改动执行安全审计', behavior: 'exec', category: 'session' },
  { command: '/pr-comments', insert: '/pr-comments ', description: '读取并处理当前 PR 的评审评论', behavior: 'exec', category: 'session' },
  { command: '/init', insert: '/init', description: '分析项目并初始化 / 更新 CLAUDE.md', behavior: 'exec', category: 'session' },
  { command: '/rename', insert: '/rename ', description: '重命名当前会话标题', behavior: 'exec', category: 'session' },
  { command: '/add-dir', insert: '/add-dir ', description: '将额外工作目录加入当前会话上下文', behavior: 'exec', category: 'session' },
  { command: '/export', insert: '/export ', description: '导出当前会话对话记录', behavior: 'exec', category: 'session' },
  { command: '/insights', insert: '/insights', description: '生成近期会话效率与协作洞察报告', behavior: 'exec', category: 'session' },

  // 终端交互类（发送后自动切至终端模式操作原生 TUI）
  { command: '/config', insert: '/config', description: '打开 Claude Code 设置面板', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/mcp', insert: '/mcp', description: '管理 MCP 服务器连接与工具', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/hooks', insert: '/hooks', description: '查看或配置 Claude Code Hooks', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/agents', insert: '/agents', description: '管理自定义子智能体（Subagents）', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/skills', insert: '/skills', description: '在终端查看已加载的技能清单', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/plugin', insert: '/plugin', description: '浏览与管理 Claude Code 插件', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/permissions', insert: '/permissions', description: '管理允许 / 拒绝工具权限规则', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/memory', insert: '/memory', description: '查看或编辑 CLAUDE.md 与记忆文件', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/rewind', insert: '/rewind', description: '回退对话或代码检查点', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/help', insert: '/help', description: '查看内置斜杠命令与快捷键帮助', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/keybindings', insert: '/keybindings', description: '查看或自定义快捷键绑定', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/fast', insert: '/fast', description: '切换快速输出模式', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/theme', insert: '/theme', description: '切换远端终端配色主题', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/vim', insert: '/vim', description: '切换 Vim 输入编辑模式', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/statusline', insert: '/statusline', description: '配置终端底栏状态行', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/output-style', insert: '/output-style', description: '切换回复输出风格', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/terminal-setup', insert: '/terminal-setup', description: '配置终端换行与快捷键集成', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/ide', insert: '/ide', description: '查看或连接 IDE 集成', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/login', insert: '/login', description: '登录或切换 Anthropic 账户', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/logout', insert: '/logout', description: '退出当前账户登录', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/upgrade', insert: '/upgrade', description: '查看账户方案升级选项', behavior: 'terminal', category: 'terminal', badge: '终端交互' },
  { command: '/feedback', insert: '/feedback', description: '向 Anthropic 提交反馈或问题报告', behavior: 'terminal', category: 'terminal', badge: '终端交互' },

  // 高危/保护命令（二次确认后才允许发送）
  {
    command: '/resume',
    insert: '/resume',
    description: '在终端切换历史会话（建议从左侧会话栏恢复，避免破坏共享绑定）',
    behavior: 'guarded',
    category: 'terminal',
    badge: '需确认',
    guardMessage: '在终端内直接执行 /resume 会更换当前共享会话的 UUID，建议使用左侧会话栏打开历史会话。确定仍要发送并在终端中操作？',
  },
  {
    command: '/exit',
    insert: '/exit',
    description: '退出远端 Claude 会话进程（将断开所有已连接设备）',
    behavior: 'guarded',
    category: 'terminal',
    badge: '需确认',
    guardMessage: '发送 /exit 将终止远端 Claude 进程并关闭此共享会话。确定继续？',
  },
  {
    command: '/quit',
    insert: '/quit',
    description: '退出远端 Claude 会话进程（同 /exit）',
    behavior: 'guarded',
    category: 'terminal',
    badge: '需确认',
    guardMessage: '发送 /quit 将终止远端 Claude 进程并关闭此共享会话。确定继续？',
  },
]

export function sanitizeRemoteCommandCatalog(raw: unknown): RemoteCommandCatalog {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const skills: RemoteSkillEntry[] = []
  const commands: RemoteCommandEntry[] = []
  const validName = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,79}$/

  if (Array.isArray(obj.skills)) {
    for (const item of obj.skills) {
      if (!item || typeof item !== 'object') continue
      const r = item as Record<string, unknown>
      if (typeof r.name !== 'string' || !validName.test(r.name)) continue
      const source = r.source === 'project' || r.source === 'user' || r.source === 'plugin' || r.source === 'synced' ? r.source : 'user'
      const desc = typeof r.description === 'string' ? r.description.slice(0, 160) : ''
      const plugin = typeof r.plugin === 'string' && r.plugin.length <= 48 ? r.plugin : undefined
      skills.push({ name: r.name, command: '/' + r.name, description: desc, source, ...(plugin ? { plugin } : {}) })
      if (skills.length >= 160) break
    }
  }
  if (Array.isArray(obj.commands)) {
    for (const item of obj.commands) {
      if (!item || typeof item !== 'object') continue
      const r = item as Record<string, unknown>
      if (typeof r.name !== 'string' || !validName.test(r.name)) continue
      const source = r.source === 'project' || r.source === 'user' || r.source === 'plugin' ? r.source : 'user'
      const desc = typeof r.description === 'string' ? r.description.slice(0, 160) : ''
      const plugin = typeof r.plugin === 'string' && r.plugin.length <= 48 ? r.plugin : undefined
      commands.push({ name: r.name, command: '/' + r.name, description: desc, source, ...(plugin ? { plugin } : {}) })
      if (commands.length >= 80) break
    }
  }
  return { skills, commands }
}

export function buildSlashCatalog(remote?: RemoteCommandCatalog): SlashCommandEntry[] {
  const seen = new Set<string>()
  const result: SlashCommandEntry[] = []

  // 1. 内置常用放最前
  for (const item of BUILTIN_SLASH_COMMANDS) {
    if (item.category === 'common') {
      seen.add(item.command.toLowerCase())
      result.push(item)
    }
  }
  // 2. 动态远端技能（与 @ 技能保持同步）
  if (remote?.skills?.length) {
    for (const skill of remote.skills) {
      const key = skill.command.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      result.push({
        command: skill.command,
        insert: skill.command + ' ',
        description: skill.description || SKILL_SOURCE_LABELS[skill.source],
        behavior: 'exec',
        category: 'skill',
        badge: skill.plugin ? skill.plugin : SKILL_SOURCE_LABELS[skill.source],
        source: skill.source,
      })
    }
  }
  // 3. 动态自定义命令（.claude/commands/*.md）
  if (remote?.commands?.length) {
    for (const cmd of remote.commands) {
      const key = cmd.command.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      result.push({
        command: cmd.command,
        insert: cmd.command + ' ',
        description: cmd.description || '自定义命令',
        behavior: 'exec',
        category: 'custom',
        badge: cmd.source === 'project' ? '项目命令' : cmd.plugin || '自定义',
        source: cmd.source,
      })
    }
  }
  // 4. 其余内置会话诊断与终端交互命令
  for (const item of BUILTIN_SLASH_COMMANDS) {
    if (item.category !== 'common' && !seen.has(item.command.toLowerCase())) {
      seen.add(item.command.toLowerCase())
      result.push(item)
    }
  }
  return result
}

function matchScore(name: string, description: string, query: string): number {
  if (!query) return 1
  const q = query.toLowerCase()
  const n = name.toLowerCase()
  const shortName = n.includes(':') ? n.slice(n.lastIndexOf(':') + 1) : n
  if (n === q || shortName === q) return 100
  if (n.startsWith(q) || shortName.startsWith(q)) return 80
  if (n.includes(q)) return 60
  if (description.toLowerCase().includes(q)) return 30
  return 0
}

export function filterSlashCommands(catalog: SlashCommandEntry[], query: string, limit = 40): SlashCommandEntry[] {
  const q = query.trim().toLowerCase()
  if (!q) return catalog.slice(0, limit)
  const scored = catalog
    .map((entry, idx) => ({ entry, idx, score: matchScore(entry.command.slice(1), entry.description, q) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
  return scored.slice(0, limit).map(item => item.entry)
}

export function filterSkills(skills: RemoteSkillEntry[], query: string, limit = 20): RemoteSkillEntry[] {
  const q = query.trim().toLowerCase()
  if (!q) return skills.slice(0, limit)
  const scored = skills
    .map((skill, idx) => ({ skill, idx, score: matchScore(skill.name, skill.description, q) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
  return scored.slice(0, limit).map(item => item.skill)
}

export interface SlashClassification {
  command: string
  args: string
  behavior: SlashBehavior
  entry?: SlashCommandEntry
  controlTarget?: 'model' | 'effort' | 'plan'
  guardMessage?: string
}

export function classifySubmittedSlash(text: string, remote?: RemoteCommandCatalog): SlashClassification | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  const match = /^(\/[A-Za-z0-9][A-Za-z0-9_.:-]{0,79})(?:\s+([\s\S]*))?$/.exec(trimmed)
  if (!match) return null
  const command = match[1]
  const args = (match[2] ?? '').trim()
  const lower = command.toLowerCase()
  const catalog = buildSlashCatalog(remote)
  const entry = catalog.find(item => item.command.toLowerCase() === lower)
  if (!entry) {
    // 避免把类似 "/README.md 帮我看下" 的根路径文件名误判为斜杠命令
    if (/\.[A-Za-z0-9]{1,8}$/.test(command)) return null
    return { command, args, behavior: 'exec' }
  }
  // C 类控件（/model、/effort、/plan）仅在无附带参数时路由到会话 UI 控件；带参数（如 /model sonnet）直接发往远端执行。
  if (entry.behavior === 'control' && args) {
    return { command, args, behavior: 'exec', entry }
  }
  return {
    command,
    args,
    behavior: entry.behavior,
    entry,
    controlTarget: entry.controlTarget,
    guardMessage: entry.guardMessage,
  }
}

export function composeSubmissionWithSkills(skills: RemoteSkillEntry[], text: string): string {
  const cleanText = text.trim()
  if (!skills.length) return cleanText
  if (skills.length === 1 && !cleanText.startsWith('/')) {
    return cleanText ? `${skills[0].command} ${cleanText}` : skills[0].command
  }
  const list = skills.map(s => s.command).join('、')
  return cleanText
    ? `请依次调用以下技能完成任务：${list}\n\n${cleanText}`
    : `请调用以下技能：${list}`
}

const FENCE_RE = /^[─▔]{5,}(?:\s+[^\r\n]+\s+[─▔]+)?$/

/**
 * 从 xterm 缓冲区快照中抽取 B 类本地诊断命令（如 /cost、/context、/status、/doctor）的终端输出回执。
 * 仅在发现新提交的 `❯ /cmd` 行且后续回到新输入框上边框（或新输出块稳定）时返回清洗后的正文。
 */
export function extractCommandReceiptFromLines(
  beforeLines: string[],
  afterLines: string[],
  submittedCommand: string,
): string | null {
  const cmdLower = submittedCommand.trim().toLowerCase()
  if (!cmdLower.startsWith('/')) return null
  const normalize = (row: string) => row.replace(/\xa0/g, ' ').trimEnd()
  const normBefore = beforeLines.map(normalize)
  const normAfter = afterLines.map(normalize)

  // 找到所有匹配 `❯ /cmd` 的行索引，定位本次新增的命令回显行。
  const isCmdRow = (row: string) => {
    const s = row.trim()
    if (!s.startsWith('❯')) return false
    const rest = s.slice(1).trim().toLowerCase()
    return rest === cmdLower || rest.startsWith(cmdLower + ' ')
  }
  const beforeIndices = normBefore.map((r, i) => (isCmdRow(r) ? i : -1)).filter(i => i >= 0)
  const afterIndices = normAfter.map((r, i) => (isCmdRow(r) ? i : -1)).filter(i => i >= 0)
  if (!afterIndices.length) return null

  const extractBodyFrom = (lines: string[], idx: number): string => {
    const out: string[] = []
    for (let i = idx + 1; i < lines.length; i++) {
      const line = lines[i]
      const trimmed = line.trim()
      if (FENCE_RE.test(trimmed)) break
      if (/^[❯›](?:\s|$)/.test(trimmed)) break
      if (/✘\s*Auto-update failed/i.test(trimmed)) continue
      if (/^[◈◐●○]\s+(?:low|medium|high|xhigh|max)\s+·\s+\/effort/i.test(trimmed)) continue
      out.push(line.replace(/^(\s*)⎿(\s*)/, m => ' '.repeat(m.length)))
    }
    while (out.length && !out[0].trim()) out.shift()
    while (out.length && !out[out.length - 1].trim()) out.pop()
    if (!out.length) return ''
    const nonEmpty = out.filter(l => l.trim().length > 0)
    const minIndent = Math.min(...nonEmpty.map(l => (/^\s*/.exec(l)?.[0].length ?? 0)))
    return out.map(l => (l.length >= minIndent ? l.slice(minIndent) : l.trimStart())).join('\n').trim()
  }

  const lastAfterIdx = afterIndices[afterIndices.length - 1]
  let startIdx = -1
  if (afterIndices.length > beforeIndices.length) {
    startIdx = lastAfterIdx
  } else if (beforeIndices.length > 0) {
    // 固定高度 tmux 视口下旧命令可能已被顶出顶部，对比命令位置、上方上下文或正文变化来识别新一轮执行
    const lastBeforeIdx = beforeIndices[beforeIndices.length - 1]
    const beforeAbove = normBefore.slice(Math.max(0, lastBeforeIdx - 4), lastBeforeIdx).join('\n')
    const afterAbove = normAfter.slice(Math.max(0, lastAfterIdx - 4), lastAfterIdx).join('\n')
    const beforeBody = extractBodyFrom(normBefore, lastBeforeIdx)
    const afterBody = extractBodyFrom(normAfter, lastAfterIdx)
    if (afterBody && (lastAfterIdx !== lastBeforeIdx || afterAbove !== beforeAbove || afterBody !== beforeBody)) {
      startIdx = lastAfterIdx
    }
  }
  if (startIdx < 0) return null

  const cleaned = extractBodyFrom(normAfter, startIdx)
  return cleaned || null
}
