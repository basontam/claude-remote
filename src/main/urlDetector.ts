// URL 检测器 — 从终端输出中识别 localhost/OAuth URL
// 主进程通过 IPC 接收，决定是否自动打开浏览器

import { ipcMain, shell } from 'electron'
import { isClaudeSignIn } from '../shared/claudeAuth'

// 匹配多种常见 URL 模式
const URL_PATTERNS = [
  // localhost / 127.0.0.1 / 0.0.0.0 / 192.168.x.x
  /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(?::\d+)?(?:\/[^\s\x1b]*)?/gi,
  // 通用 https URL（OAuth 等）
  /https:\/\/[a-zA-Z0-9.-]+\.(?:com|cn|io|org|net|dev|app)[a-zA-Z0-9-/?=&_.#%:]*/gi,
]

// OAuth 关键词检测（用于判断是否优先弹出）
const OAUTH_KEYWORDS = [
  'oauth', 'authorize', 'login', 'sign in', 'auth/callback', 'passport',
  '登录', '授权', '认证', 'verify',
]

// 已弹出过的 URL（避免重复弹出）
const recentlyOpened = new Set<string>()
const URL_DEDUP_MS = 60 * 1000  // 60 秒内不重复

function shouldAutoOpen(url: string, context: string): boolean {
  const lower = (url + ' ' + context).toLowerCase()
  // localhost 总是自动打开（用于前端预览）
  if (/localhost|127\.0\.0\.1|0\.0\.0\.0/i.test(url)) return true
  // OAuth 关键词
  if (OAUTH_KEYWORDS.some(k => lower.includes(k))) return true
  return false
}

interface DetectedUrl {
  url: string
  reason: 'localhost' | 'oauth' | 'other'
  context: string  // 检测到 URL 的那一行上下文
}

export function setupUrlDetectorIPC() {
  // 渲染进程把 PTY 输出片段发过来分析
  ipcMain.handle('url:detect', (_event, paneId: number, text: string): DetectedUrl[] => {
    const urls = new Set<string>()
    for (const pattern of URL_PATTERNS) {
      const matches = text.matchAll(pattern)
      for (const m of matches) {
        urls.add(m[0])
      }
    }

    const detected: DetectedUrl[] = []
    // 同一段输出的 context 也可能带有登录 URL。
    for(const url of urls){
      const parsed=URL.parse(url)
      if(parsed&&isClaudeSignIn(parsed))return []
    }
    const now = Date.now()

    for (const url of urls) {
      // 清理 URL 末尾的标点
      const cleanUrl = url.replace(/[.,;:'")\]]+$/, '')
      const dedupKey = `${paneId}::${cleanUrl}`

      // 60 秒去重
      if (recentlyOpened.has(dedupKey)) {
        const t = (recentlyOpened as any)[dedupKey + ':t']
        if (t && now - t < URL_DEDUP_MS) continue
      }
      recentlyOpened.add(dedupKey)
      ;(recentlyOpened as any)[dedupKey + ':t'] = now

      // 启动定时清理
      setTimeout(() => recentlyOpened.delete(dedupKey), URL_DEDUP_MS)

      const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/i.test(cleanUrl)
      const isOAuth = OAUTH_KEYWORDS.some(k => (cleanUrl.toLowerCase() + text.toLowerCase()).includes(k))

      detected.push({
        url: cleanUrl,
        reason: isLocal ? 'localhost' : (isOAuth ? 'oauth' : 'other'),
        context: text.slice(0, 200),
      })
    }

    return detected
  })

  // 在外部浏览器打开（fallback）
  // H-3 修复：原实现不校验协议，渲染端被攻破时可传 file:// 打开本地文件，
  // 或用自定义 scheme 触发本机已注册的处理程序（近似任意程序启动）。
  ipcMain.handle('url:openExternal', (_event, url: string) => {
    if (typeof url !== 'string' || url.length > 2048) return false
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      console.warn('[URL] blocked malformed url')
      return false
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      console.warn(`[URL] blocked non-http(s) protocol: ${parsed.protocol}`)
      return false
    }
    shell.openExternal(url)
    return true
  })
}

// 限制 recentlyOpened 大小
setInterval(() => {
  if (recentlyOpened.size > 200) {
    recentlyOpened.clear()
  }
}, 5 * 60 * 1000)
