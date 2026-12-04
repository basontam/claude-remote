import React, { useState } from 'react'
import type { Block } from '../utils/promptDetector'

interface Props {
  block: Block
}

export default function BlockItem({ block }: Props) {
  const duration = block.endTime
    ? formatDuration(block.endTime - block.startTime)
    : '...'
  const [copied, setCopied] = useState<'' | 'output' | 'cmd'>('')

  const flash = (which: 'output' | 'cmd') => {
    setCopied(which)
    setTimeout(() => setCopied(''), 1200)
  }

  const copyOutput = () => {
    navigator.clipboard.writeText(stripAnsi(block.output)).then(() => flash('output')).catch(() => {})
  }

  // T2：原「More options」是无行为的空按钮，实现为复制命令本身
  const copyCommand = () => {
    navigator.clipboard.writeText(block.command).then(() => flash('cmd')).catch(() => {})
  }

  return (
    <div className="mb-3 rounded-lg border border-border-subtle bg-term-bg overflow-hidden">
      {/* Block 标题栏 */}
      <div className="flex items-center justify-between px-3 py-1.5 bg-surface border-b border-border-subtle">
        <div className="flex items-center gap-2 text-xs text-text-muted">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-text-placeholder">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
          </svg>
          <span>{block.cwd}</span>
          <span className="text-text-placeholder">({duration})</span>
          {copied && (
            <span className="text-accent-green">
              {copied === 'output' ? '✓ output copied' : '✓ command copied'}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={copyOutput}
            className="p-1 rounded hover:bg-sidebar-hover text-text-placeholder hover:text-text-primary transition-colors"
            title="Copy output"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
            </svg>
          </button>
          <button
            onClick={copyCommand}
            className="p-1 rounded hover:bg-sidebar-hover text-text-placeholder hover:text-text-primary transition-colors"
            title="Copy command"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="4 17 10 11 4 5" />
              <line x1="12" y1="19" x2="20" y2="19" />
            </svg>
          </button>
        </div>
      </div>

      {/* 命令名称 */}
      <div className="px-3 py-1.5 border-b border-border-subtle">
        <span className="text-sm font-medium text-accent-green">{block.command}</span>
      </div>

      {/* 输出内容 */}
      {block.output && (
        <div className="px-3 py-2 border-l-2 border-accent-green/30 ml-3 mr-3 my-2">
          <pre className="text-xs text-text-secondary font-mono whitespace-pre-wrap break-all max-h-[300px] overflow-y-auto">
            {stripAnsi(block.output)}
          </pre>
        </div>
      )}
    </div>
  )
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  const s = ms / 1000
  if (s < 60) return `${s.toFixed(1)}s`
  const m = Math.floor(s / 60)
  const rem = s % 60
  return `${m}m ${rem.toFixed(0)}s`
}

function stripAnsi(str: string): string {
  return str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
}
