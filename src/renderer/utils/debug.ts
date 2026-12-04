// 轻量调试日志开关。
//
// 背景：项目里散落 28 处 console.log（其中 TerminalPane 的 [TabComp] 系列会把用户
// 每次按键的输入内容打到控制台），生产版本既刷屏又泄露输入内容。
//
// 用法：import { debug } from '../utils/debug'  →  debug('TabComp', 'msg', value)
// 开启方式（任一）：
//   - 开发模式（import.meta.env.DEV）自动开启
//   - 生产版本临时排查：控制台执行 localStorage.setItem('ttmux:debug', '1') 后刷新
//   - 只看某个标签：localStorage.setItem('ttmux:debug', 'TabComp,Paste')

function resolveFlag(): { enabled: boolean; tags: Set<string> | null } {
  try {
    const raw = localStorage.getItem('ttmux:debug')
    if (raw) {
      if (raw === '1' || raw === 'true' || raw === '*') return { enabled: true, tags: null }
      const tags = new Set(raw.split(',').map(s => s.trim()).filter(Boolean))
      return { enabled: tags.size > 0, tags }
    }
  } catch {
    // localStorage 不可用（极少见）时按关闭处理
  }
  const isDev = typeof import.meta !== 'undefined' && (import.meta as any)?.env?.DEV
  return { enabled: !!isDev, tags: null }
}

let flag = resolveFlag()

/** 运行时重新读取开关（改完 localStorage 无需刷新） */
export function refreshDebugFlag(): void {
  flag = resolveFlag()
}

export function debug(tag: string, ...args: unknown[]): void {
  if (!flag.enabled) return
  if (flag.tags && !flag.tags.has(tag)) return
  console.log(`[${tag}]`, ...args)
}

export function isDebugEnabled(): boolean {
  return flag.enabled
}
