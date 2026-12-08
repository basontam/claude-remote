import React from 'react'
import type { SplitNode, PaneInfo } from '../App'
import type { BallEventType } from '../../shared/notification'
import TerminalPane from './TerminalPane'
import BrowserPane from './BrowserPane'
import Icon from './WorkbenchIcon'
import {BrowserActions, type BrowserRequest, type BrowserTarget, type OpenBrowser} from './BrowserActions'

function TerminalBrowserScope({paneId,open,children}:{paneId:number;open?:OpenBrowser;children:React.ReactNode}) {
  const dispatch=React.useCallback((target?:BrowserTarget)=>open?.(paneId,target)??false,[open,paneId])
  return <BrowserActions.Provider value={dispatch}>{children}</BrowserActions.Provider>
}

export interface SplitContainerProps {
  sessionHeading?:string
  visible?:boolean
  node: SplitNode
  panes: Map<number, PaneInfo>
  activePaneId: number
  onFocus: (paneId: number) => void
  onNotification: (paneId: number, title: string, body: string, agent?: string, type?: BallEventType) => void
  onOpenBrowser?: OpenBrowser
  browserPaneId?: number
  browserRequests?: readonly BrowserRequest[]
  onBrowserConsumed?: (through:number)=>void
  onSplitPane?: (sourcePaneId: number, direction: 'horizontal' | 'vertical') => void
  onClosePane?: (paneId: number) => void
  onConvertToTerminal?: (paneId: number) => void
  /** 当前工作区是否只剩一个 pane（用于禁用关闭按钮） */
  isSinglePane?: boolean
  /** T4：分隔条拖拽回调。path 为节点在 split 树中的路径（'' 根，'f' first，'s' second） */
  onRatioChange?: (path: string, ratio: number) => void
  /** 当前节点路径，递归时由父级拼接，根节点省略 */
  path?: string
  /** V6-4：有未读通知的 pane 集合（画通知环用） */
  unreadPanes?: Set<number>
}

export default function SplitContainer(props: SplitContainerProps) {
  const { node, panes, activePaneId, onFocus, onNotification,
          onOpenBrowser, onSplitPane, onClosePane, onConvertToTerminal,
          isSinglePane, onRatioChange, path = '', unreadPanes } = props

  if (node.type === 'leaf') {
    const pane = panes.get(node.paneId)
    if (!pane) return <div className="bg-term-bg flex-1" />

    const isActive = pane.id === activePaneId
    // V6-4：未读时用琥珀色环高亮（对齐 cmux 的通知环），优先级高于普通激活环
    const hasUnread = !!unreadPanes?.has(pane.id)
    const ringClass = hasUnread
      ? 'ring-2 ring-amber-400/70'
      : isActive ? 'ring-1 ring-accent/30' : ''
    return (
      <div
        className={`flex-1 h-full w-full flex flex-col ${isSinglePane ? '':ringClass}`}
        onClick={() => onFocus(pane.id)}
      >
        {(!isSinglePane || pane.type!=='terminal') && <PaneHeader
          pane={pane}
          canClose={!isSinglePane}
          onOpenBrowser={() => onOpenBrowser?.(pane.id)}
          onSplit={(dir) => onSplitPane?.(pane.id, dir)}
          onClose={() => onClosePane?.(pane.id)}
          onConvertToTerminal={() => onConvertToTerminal?.(pane.id)}
        />}

        <div className="flex-1 relative overflow-hidden">
          {pane.deferredRestore && pane.remote ? (
            <button type="button" className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-term-bg text-text-muted hover:text-text-primary focus-visible:outline-accent"
              onClick={e => { e.stopPropagation(); onFocus(pane.id) }} aria-label={`重新连接 ${pane.remote.host} 的 ${pane.title || '远端会话'}`}>
              <span className="inline-flex items-center justify-center w-9 h-9 rounded-full border border-border-subtle bg-sidebar-bg text-accent"><Icon name="reconnect"/></span>
              <span className="text-sm font-medium">会话未连接</span>
              <span className="text-xs opacity-80">点击重新连接 {pane.remote.host}</span>
            </button>
          ) : pane.type === 'terminal' ? (
            <TerminalBrowserScope paneId={pane.id} open={onOpenBrowser}><TerminalPane
              key={pane.id + ':' + (pane.remoteAttempt ?? 0)}
              sessionHeading={props.sessionHeading} active={isActive}
              visible={props.visible}
              pane={pane}
              onNotification={(title, body, agent, type) => onNotification(pane.id, title, body, agent, type)}
              onUrlDetected={url => onOpenBrowser?.(pane.id,{kind:'web',url})}
            /></TerminalBrowserScope>
          ) : (
            <BrowserPane url={pane.url || 'about:blank'} requests={props.browserPaneId===pane.id?props.browserRequests:undefined} onConsumed={props.onBrowserConsumed} />
          )}
        </div>
      </div>
    )
  }

  const flexDir = node.direction === 'horizontal' ? 'flex-row' : 'flex-col'
  const firstSize = `${node.ratio * 100}%`
  const secondSize = `${(1 - node.ratio) * 100}%`
  const isHorizontal = node.direction === 'horizontal'

  // T4：分隔条拖拽调整比例。
  // 用「递归路径」（'' / 'f' / 'fs' ...）定位节点，而不是给 SplitNode 加 id ——
  // 后者要动持久化格式并处理旧 session.json 迁移，成本高且有兼容风险。
  const containerRef = React.useRef<HTMLDivElement>(null)
  const draggingRef = React.useRef(false)

  const onDividerMouseDown = (e: React.MouseEvent) => {
    if (!onRatioChange) return
    e.preventDefault()
    e.stopPropagation()
    draggingRef.current = true
    const container = containerRef.current
    if (!container) return

    // 拖拽期间禁用子元素事件，避免鼠标落到 xterm 上产生文本选区
    container.style.userSelect = 'none'
    const panes = container.querySelectorAll<HTMLElement>(':scope > div')
    panes.forEach(p => { p.style.pointerEvents = 'none' })

    let rafId = 0
    let latestRatio = node.ratio

    const onMove = (ev: MouseEvent) => {
      const rect = container.getBoundingClientRect()
      const size = isHorizontal ? rect.width : rect.height
      if (size <= 0) return
      const offset = isHorizontal ? ev.clientX - rect.left : ev.clientY - rect.top
      // clamp 防止某一侧被压到 0（终端 fit 会异常）
      latestRatio = Math.min(0.85, Math.max(0.15, offset / size))
      if (rafId) return
      rafId = requestAnimationFrame(() => {
        rafId = 0
        onRatioChange(path, latestRatio)
      })
    }

    const onUp = () => {
      draggingRef.current = false
      if (rafId) cancelAnimationFrame(rafId)
      container.style.userSelect = ''
      panes.forEach(p => { p.style.pointerEvents = '' })
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      // 最终值再提交一次，确保 rAF 被取消时不丢最后一帧
      onRatioChange(path, latestRatio)
    }

    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }

  return (
    <div ref={containerRef} className={`flex ${flexDir} h-full w-full`}>
      <div style={{ flexBasis: firstSize }} className="flex overflow-hidden">
        <SplitContainer {...props} node={node.first} path={path + 'f'} />
      </div>
      {/* 视觉仍是 1px 细线，但外层有 5px 透明热区便于抓取 */}
      <div
        onMouseDown={onDividerMouseDown}
        className={`${isHorizontal ? 'w-[5px] cursor-col-resize' : 'h-[5px] cursor-row-resize'} flex-shrink-0 flex items-center justify-center group`}
        style={{ touchAction: 'none' }}
      >
        <div className={`${isHorizontal ? 'w-px h-full' : 'h-px w-full'} bg-surface-hover group-hover:bg-accent/60 transition-colors`} />
      </div>
      <div style={{ flexBasis: secondSize }} className="flex overflow-hidden">
        <SplitContainer {...props} node={node.second} path={path + 's'} />
      </div>
    </div>
  )
}

// ─── Pane 顶部工具栏 ───
function PaneHeader({
  pane, canClose, onOpenBrowser, onSplit, onClose, onConvertToTerminal,
}: {
  pane: PaneInfo
  canClose: boolean
  onOpenBrowser: () => void
  onSplit: (dir: 'horizontal' | 'vertical') => void
  onClose: () => void
  onConvertToTerminal: () => void
}) {
  const isTerminal = pane.type === 'terminal'

  return (
    <div className="h-7 flex items-center px-2 bg-sidebar-bg border-b border-border-subtle flex-shrink-0 select-none">
      {/* Pane 类型图标 + 标题 */}
      <div className="flex items-center gap-1.5 min-w-0 flex-1">
        <span className="text-xs flex-shrink-0">
          {isTerminal ? (
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-accent">
              <polyline points="4 17 10 11 4 5" />
              <line x1="12" y1="19" x2="20" y2="19" />
            </svg>
          ) : (
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-blue-400">
              <circle cx="12" cy="12" r="10" />
              <line x1="2" y1="12" x2="22" y2="12" />
              <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
            </svg>
          )}
        </span>
        <span className="text-xs text-text-muted truncate">
          {pane.title || (isTerminal ? 'Terminal' : 'Browser')}
        </span>
      </div>

      {/* 工具按钮（hover 显示） */}
      <div className="flex items-center gap-0.5 flex-shrink-0">
        {/* 浏览器/终端切换 — Mac cmux 同款 🌐 */}
        {isTerminal ? (
          <button
            onClick={(e) => { e.stopPropagation(); onOpenBrowser() }}
            className="w-6 h-6 flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-sidebar-hover rounded"
            title="Open browser in split"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <line x1="2" y1="12" x2="22" y2="12" />
              <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
            </svg>
          </button>
        ) : (
          <button
            onClick={(e) => { e.stopPropagation(); onConvertToTerminal() }}
            className="w-6 h-6 flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-sidebar-hover rounded"
            title="Switch to terminal"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="4 17 10 11 4 5" />
              <line x1="12" y1="19" x2="20" y2="19" />
            </svg>
          </button>
        )}

        {/* 水平分屏 */}
        <button
          onClick={(e) => { e.stopPropagation(); onSplit('horizontal') }}
          className="w-6 h-6 flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-sidebar-hover rounded"
          title="Split horizontally (Ctrl+Shift+D)"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="1" />
            <line x1="12" y1="3" x2="12" y2="21" />
          </svg>
        </button>

        {/* 垂直分屏 */}
        <button
          onClick={(e) => { e.stopPropagation(); onSplit('vertical') }}
          className="w-6 h-6 flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-sidebar-hover rounded"
          title="Split vertically (Ctrl+Shift+E)"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="1" />
            <line x1="3" y1="12" x2="21" y2="12" />
          </svg>
        </button>

        {/* 关闭 */}
        <button
          onClick={(e) => { e.stopPropagation(); if (canClose) onClose() }}
          disabled={!canClose}
          className={`w-6 h-6 flex items-center justify-center rounded ${
            canClose
              ? 'text-text-muted hover:text-red-400 hover:bg-sidebar-hover'
              : 'text-gray-700 cursor-not-allowed opacity-30'
          }`}
          title={canClose ? 'Close pane' : 'Cannot close the only remaining pane'}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </div>
    </div>
  )
}
