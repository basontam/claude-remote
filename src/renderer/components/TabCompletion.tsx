import React, { useEffect, useState } from 'react'
import { completionEngine } from '../utils/completionEngine'

interface Props {
  suggestion: string | null
  input: string
  visible: boolean
}

export default function TabCompletion({ suggestion, input, visible }: Props) {
  const [count, setCount] = useState(0)
  useEffect(() => {
    if (input) setCount(completionEngine.countSuggestions(input))
    else setCount(0)
  }, [input, suggestion])

  // 是否应该展示内容
  const active = !!(
    visible && suggestion && input &&
    suggestion.toLowerCase().startsWith(input.toLowerCase()) &&
    suggestion.length > input.length
  )
  const suffix = active ? suggestion!.slice(input.length) : ''

  // 注意：即使不显示也保持节点挂载，只切换 visibility。
  // 原实现用 `return null` 直接卸载整个节点，接受补全时的卸载会造成 DOM 结构变动，
  // 进而让 xterm 的 textarea 失焦（光标变空心描边、Enter 失效，必须点一下才能恢复）。
  return (
    <div
      className="absolute bottom-0 left-0 right-0 px-3 py-1 bg-surface border-t border-border-subtle z-20 pointer-events-none"
      style={{
        visibility: active ? 'visible' : 'hidden',
        // 隐藏时不占据布局高度，避免终端可视区被压缩
        height: active ? undefined : 0,
        overflow: 'hidden',
        padding: active ? undefined : 0,
        borderTopWidth: active ? undefined : 0,
      }}
      aria-hidden={!active}
    >
      <div className="flex items-center gap-2 text-xs">
        <span className="text-accent-green">{'»'}</span>
        <span className="text-text-muted font-mono">{input}</span>
        <span className="text-text-placeholder italic font-mono">{suffix}</span>
        <span className="ml-auto text-text-placeholder text-[10px]">
          {count > 1
            ? `Tab to accept · Shift+Tab to cycle (${count} matches)`
            : 'Tab to accept'}
        </span>
      </div>
    </div>
  )
}
