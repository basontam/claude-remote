import React from 'react'
import BlockItem from './BlockItem'
import type { Block } from '../utils/promptDetector'

interface Props {
  blocks: Block[]
  visible: boolean
  onClose?: () => void
}

export default function BlockOverlay({ blocks, visible, onClose }: Props) {
  // 注意：不再因 blocks 为空就返回 null —— 用户主动打开视图时应看到空状态提示，
  // 否则按下快捷键"什么都没发生"，会被当成功能坏了
  if (!visible) return null

  return (
    <div className="absolute inset-0 overflow-hidden bg-term-bg z-10 flex flex-col">
      {/* 标题栏：明确当前处于 Block 视图 + 关闭入口 */}
      <div className="flex items-center justify-between px-3 py-1.5 border-b border-border-subtle bg-sidebar-bg flex-shrink-0">
        <div className="flex items-center gap-2 text-xs text-text-muted">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="7" rx="1" />
            <rect x="3" y="14" width="18" height="7" rx="1" />
          </svg>
          <span>Command Blocks</span>
          <span className="text-text-placeholder">({blocks.length})</span>
        </div>
        <button
          onClick={onClose}
          className="text-text-muted hover:text-text-primary px-1 text-xs"
          title="Close (Ctrl+Shift+O)"
        >✕</button>
      </div>

      <div className="flex-1 overflow-y-auto px-2 py-2">
        {blocks.length === 0 ? (
          <div className="h-full flex items-center justify-center text-xs text-text-placeholder">
            还没有捕获到命令块 — 在终端里执行一条命令后再打开
          </div>
        ) : (
          // 最新的排在最上面，便于查看刚执行完的命令
          [...blocks].reverse().map(block => (
            <BlockItem key={block.id} block={block} />
          ))
        )}
      </div>
    </div>
  )
}
