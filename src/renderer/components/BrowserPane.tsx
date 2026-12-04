import React, { useState, useRef, useEffect } from 'react'

interface BrowserTab {
  id: number
  url: string
  title: string
  loading: boolean
}

interface Props {
  url: string
}

const HOMEPAGE = 'about:blank'
const ZOOM_KEY = 'ttmux.browser.zoom'
const ZOOM_LEVELS = [0.5, 0.67, 0.75, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0]

export default function BrowserPane({ url: initialUrl }: Props) {
  const [tabs, setTabs] = useState<BrowserTab[]>([
    { id: 1, url: initialUrl || HOMEPAGE, title: '新标签页', loading: false }
  ])
  const [activeTabId, setActiveTabId] = useState(1)
  const [inputUrl, setInputUrl] = useState(initialUrl || HOMEPAGE)
  const [canGoBack, setCanGoBack] = useState(false)
  const [canGoForward, setCanGoForward] = useState(false)
  const [zoom, setZoom] = useState<number>(() => {
    const saved = localStorage.getItem(ZOOM_KEY)
    return saved ? Number(saved) : 1.0
  })
  const webviewRefs = useRef<Map<number, any>>(new Map())
  const nextIdRef = useRef(2)

  const activeTab = tabs.find(t => t.id === activeTabId) || tabs[0]

  // 持久化缩放
  useEffect(() => {
    localStorage.setItem(ZOOM_KEY, String(zoom))
    // 应用缩放到所有 webview
    webviewRefs.current.forEach(wv => {
      try {
        if (typeof wv.setZoomFactor === 'function') {
          wv.setZoomFactor(zoom)
        }
      } catch {}
    })
  }, [zoom])

  // 当外部传入新 url 时，更新当前标签页
  useEffect(() => {
    if (initialUrl && initialUrl !== activeTab.url) {
      setTabs(prev => prev.map(t => t.id === activeTabId ? { ...t, url: initialUrl } : t))
      setInputUrl(initialUrl)
    }
  }, [initialUrl])

  // 同步当前 webview 的事件
  useEffect(() => {
    const wv = webviewRefs.current.get(activeTabId)
    if (!wv) return

    const updateNavState = () => {
      try {
        setCanGoBack(wv.canGoBack())
        setCanGoForward(wv.canGoForward())
        const newUrl = wv.getURL()
        if (newUrl) setInputUrl(newUrl)
        const newTitle = wv.getTitle() || ''
        setTabs(prev => prev.map(t => t.id === activeTabId ? { ...t, url: newUrl || t.url, title: newTitle || t.title } : t))
      } catch {}
    }
    const onStart = () => {
      setTabs(prev => prev.map(t => t.id === activeTabId ? { ...t, loading: true } : t))
    }
    const onStop = () => {
      setTabs(prev => prev.map(t => t.id === activeTabId ? { ...t, loading: false } : t))
      updateNavState()
      // 应用 zoom
      try { wv.setZoomFactor?.(zoom) } catch {}
    }
    const onDomReady = () => {
      try { wv.setZoomFactor?.(zoom) } catch {}
    }

    wv.addEventListener('did-navigate', updateNavState)
    wv.addEventListener('did-navigate-in-page', updateNavState)
    wv.addEventListener('did-start-loading', onStart)
    wv.addEventListener('did-stop-loading', onStop)
    wv.addEventListener('page-title-updated', updateNavState)
    wv.addEventListener('dom-ready', onDomReady)

    return () => {
      try {
        wv.removeEventListener('did-navigate', updateNavState)
        wv.removeEventListener('did-navigate-in-page', updateNavState)
        wv.removeEventListener('did-start-loading', onStart)
        wv.removeEventListener('did-stop-loading', onStop)
        wv.removeEventListener('page-title-updated', updateNavState)
        wv.removeEventListener('dom-ready', onDomReady)
      } catch {}
    }
  }, [activeTabId, zoom])

  // 对所有 webview 拦截 new-window / will-navigate（target=_blank、window.open、Ctrl+点击等）
  // 改为在当前浏览器面板的新标签页中打开，而不是弹出系统浏览器或独立窗口
  useEffect(() => {
    const cleanups: Array<() => void> = []
    tabs.forEach(t => {
      const wv = webviewRefs.current.get(t.id)
      if (!wv) return
      const onNewWindow = (e: any) => {
        try { e.preventDefault?.() } catch {}
        const target = e?.url
        if (target && typeof target === 'string' && !/^about:blank$/i.test(target)) {
          newTab(target)
        }
      }
      try {
        wv.addEventListener('new-window', onNewWindow)
        cleanups.push(() => { try { wv.removeEventListener('new-window', onNewWindow) } catch {} })
      } catch {}
    })
    return () => { cleanups.forEach(fn => fn()) }
  }, [tabs.length])

  // 主进程兜底：webview 内 window.open 被 setWindowOpenHandler 拦截后，URL 通过此事件回传
  useEffect(() => {
    const api = (window as any).ttmux?.browser
    if (!api?.onOpenTab) return
    const unsub = api.onOpenTab((url: string) => {
      if (url && !/^about:blank$/i.test(url)) newTab(url)
    })
    return unsub
  }, [])

  const navigate = (target: string, tabId?: number) => {
    let normalized = target.trim()
    if (!normalized) return
    if (!/^(https?|file|about):/i.test(normalized)) {
      normalized = normalized.includes('.') && !normalized.includes(' ')
        ? `https://${normalized}`
        : `https://www.bing.com/search?q=${encodeURIComponent(normalized)}`
    }
    const target_id = tabId ?? activeTabId
    setTabs(prev => prev.map(t => t.id === target_id ? { ...t, url: normalized } : t))
    if (target_id === activeTabId) setInputUrl(normalized)
    const wv = webviewRefs.current.get(target_id)
    if (wv) {
      try { wv.loadURL(normalized) } catch {}
    }
  }

  const newTab = (targetUrl?: string) => {
    const id = nextIdRef.current++
    setTabs(prev => [...prev, { id, url: targetUrl || HOMEPAGE, title: '新标签页', loading: false }])
    setActiveTabId(id)
    setInputUrl(targetUrl || HOMEPAGE)
  }

  const closeTab = (id: number) => {
    setTabs(prev => {
      const filtered = prev.filter(t => t.id !== id)
      if (filtered.length === 0) {
        // 至少保留一个空白标签
        return [{ id: nextIdRef.current++, url: HOMEPAGE, title: '新标签页', loading: false }]
      }
      if (id === activeTabId) {
        setActiveTabId(filtered[filtered.length - 1].id)
      }
      return filtered
    })
    webviewRefs.current.delete(id)
  }

  return (
    <div className="absolute inset-0 flex flex-col bg-term-bg">
      {/* 标签栏 */}
      <div className="h-9 flex items-center bg-sidebar-bg border-b border-border-subtle overflow-x-auto flex-shrink-0">
        {tabs.map(t => (
          <div
            key={t.id}
            onClick={() => { setActiveTabId(t.id); setInputUrl(t.url) }}
            className={`group flex items-center gap-1.5 px-3 h-full cursor-pointer border-r border-border-subtle max-w-[200px] min-w-[100px] ${
              t.id === activeTabId ? 'bg-term-bg text-text-primary' : 'text-text-muted hover:bg-sidebar-hover hover:text-text-secondary'
            }`}
          >
            <span className="text-xs flex-shrink-0">
              {t.loading ? (
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="animate-spin">
                  <path d="M21 12a9 9 0 11-6.219-8.56" />
                </svg>
              ) : '🌐'}
            </span>
            <span className="text-xs truncate flex-1" title={t.title || t.url}>{t.title || '新标签页'}</span>
            {tabs.length > 1 && (
              <button
                onClick={(e) => { e.stopPropagation(); closeTab(t.id) }}
                className="text-text-placeholder hover:text-text-primary opacity-0 group-hover:opacity-100 text-xs flex-shrink-0"
              >✕</button>
            )}
          </div>
        ))}
        <button
          onClick={() => newTab()}
          className="w-9 h-full flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-sidebar-hover flex-shrink-0"
          title="新标签页（Ctrl+T）" aria-label="新标签页"
        >+</button>
      </div>

      {/* 工具栏 */}
      <div className="h-9 flex items-center gap-1 px-2 bg-sidebar-bg border-b border-border-subtle flex-shrink-0">
        <button
          onClick={() => webviewRefs.current.get(activeTabId)?.goBack?.()}
          disabled={!canGoBack}
          className="w-7 h-7 flex items-center justify-center text-text-muted hover:text-text-primary disabled:opacity-30 rounded hover:bg-sidebar-hover"
          title="后退" aria-label="后退"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </button>
        <button
          onClick={() => webviewRefs.current.get(activeTabId)?.goForward?.()}
          disabled={!canGoForward}
          className="w-7 h-7 flex items-center justify-center text-text-muted hover:text-text-primary disabled:opacity-30 rounded hover:bg-sidebar-hover"
          title="前进" aria-label="前进"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="9 18 15 12 9 6" />
          </svg>
        </button>
        <button
          onClick={() => webviewRefs.current.get(activeTabId)?.reload?.()}
          className="w-7 h-7 flex items-center justify-center text-text-muted hover:text-text-primary rounded hover:bg-sidebar-hover"
          title="刷新页面" aria-label="刷新页面"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="23 4 23 10 17 10" />
            <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
          </svg>
        </button>

        <input
          type="text"
          value={inputUrl}
          onChange={e => setInputUrl(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') navigate(inputUrl) }}
          onFocus={(e) => e.currentTarget.select()}
          className="flex-1 bg-surface text-sm text-text-primary px-3 py-1 rounded mx-2 outline-none focus:ring-1 focus:ring-accent"
          placeholder="搜索或输入网址…" aria-label="网址"
        />

        {/* 缩放控制 */}
        <div className="flex items-center gap-0.5 bg-surface/50 rounded mr-1">
          <button
            onClick={() => {
              const idx = ZOOM_LEVELS.findIndex(z => z >= zoom)
              const newIdx = Math.max(0, (idx === -1 ? ZOOM_LEVELS.length - 1 : idx) - 1)
              setZoom(ZOOM_LEVELS[newIdx])
            }}
            className="w-6 h-6 flex items-center justify-center text-text-muted hover:text-text-primary rounded text-sm leading-none"
            title="缩小（Ctrl+-）" aria-label="缩小"
          >−</button>
          <button
            onClick={() => setZoom(1.0)}
            className="px-1 h-6 flex items-center justify-center text-[10px] text-text-muted hover:text-text-primary min-w-[36px]"
            title="重置缩放（Ctrl+0）" aria-label="重置缩放"
          >{Math.round(zoom * 100)}%</button>
          <button
            onClick={() => {
              const idx = ZOOM_LEVELS.findIndex(z => z > zoom)
              const newIdx = idx === -1 ? ZOOM_LEVELS.length - 1 : idx
              setZoom(ZOOM_LEVELS[newIdx])
            }}
            className="w-6 h-6 flex items-center justify-center text-text-muted hover:text-text-primary rounded text-sm leading-none"
            title="放大（Ctrl++）" aria-label="放大"
          >+</button>
        </div>

        <button
          onClick={() => webviewRefs.current.get(activeTabId)?.openDevTools?.()}
          className="w-7 h-7 flex items-center justify-center text-text-muted hover:text-text-primary rounded hover:bg-sidebar-hover"
          title="开发者工具" aria-label="开发者工具"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
        </button>
      </div>

      {/* WebView 容器 — 所有标签同时存在但只显示活跃的 */}
      <div className="flex-1 relative bg-white">
        {tabs.map(t => (
          <webview
            key={t.id}
            ref={(el: any) => {
              if (el) webviewRefs.current.set(t.id, el)
              else webviewRefs.current.delete(t.id)
            }}
            src={t.url}
            // @ts-ignore
            allowpopups="true"
            partition="persist:ttmux-browser"
            style={{
              position: 'absolute',
              inset: 0,
              display: t.id === activeTabId ? 'flex' : 'none',
              width: '100%',
              height: '100%',
            }}
          />
        ))}
      </div>
    </div>
  )
}
