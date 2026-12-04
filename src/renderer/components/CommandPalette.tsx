import React, { useLayoutEffect, useRef, useState } from 'react'
import Icon from './WorkbenchIcon'

const groups = [
  { id: 'files', icon: 'folder', title: '文件与预览', description: '远端文件、本地文件与 Office 文档' },
  { id: 'memory', icon: 'book', title: '项目记忆', description: '约定、交接与项目指令' },
  { id: 'sessions', icon: 'term', title: '会话与历史', description: '会话档案、搜索与命令面板' },
  { id: 'development', icon: 'grid', title: '开发与任务', description: 'Git、看板、提示词库与浏览器' },
] as const

interface Action {
  id: string
  group: typeof groups[number]['id']
  label: string
  shortcut?: string
  run: () => void
}

interface Props {
  actions: Action[]
  mode: 'panel' | 'dialog'
  onClose: () => void
}

export default function CommandPalette({ actions, mode, onClose }: Props) {
  const [query, setQuery] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const buttons = useRef(new Map<string, HTMLButtonElement>())
  const term = query.trim().toLowerCase()
  const shown = groups.map(group => ({
    ...group,
    actions: actions.filter(action => action.group === group.id && (
      [group.title, group.description, action.label, action.shortcut].some(text => text?.toLowerCase().includes(term))
    )),
  })).filter(group => group.actions.length > 0)
  const matches = shown.flatMap(group => group.actions)

  useLayoutEffect(() => {
    if (mode === 'dialog' && !dialog.current?.open) dialog.current?.showModal()
    input.current?.focus()
  }, [mode])

  function close() {
    if (dialog.current?.open) dialog.current.close()
    else onClose()
  }

  function run(action: Action) {
    close()
    action.run()
  }

  function handleKey(event: React.KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.stopPropagation()
      event.preventDefault()
      close()
    } else if (event.key === 'Enter' && event.target === input.current && matches[0]) {
      event.preventDefault()
      run(matches[0])
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const current = matches.findIndex(action => buttons.current.get(action.id) === event.target)
      const next = event.key === 'ArrowDown' ? Math.min(current + 1, matches.length - 1) : current - 1
      if (next < 0) input.current?.focus()
      else buttons.current.get(matches[next].id)?.focus()
    }
  }

  const content = <div className="workspace-tools-inner">
    <header>
      <h1 id="workspace-tools-title">工作区工具</h1>
      <button type="button" className="workspace-tools-close" aria-label="关闭工作区工具" onClick={close}><Icon name="close" /></button>
    </header>
    <input ref={input} type="search" aria-label="搜索工具和命令" placeholder="搜索工具和命令…"
      value={query} onChange={event => setQuery(event.currentTarget.value)} />
    {shown.length === 0 && <p className="workspace-tools-empty" role="status">没有匹配的工具</p>}
    {shown.map(group => (
      <section key={group.id} className="workspace-tools-card" aria-labelledby={'tools-'+group.id}>
        <div className="workspace-tools-label">
          <Icon name={group.icon} />
          <div><h2 id={'tools-'+group.id}>{group.title}</h2><p>{group.description}</p></div>
        </div>
        <div className="workspace-tools-actions">
          {group.actions.map(action => <button key={action.id} type="button"
            ref={element => { if (element) buttons.current.set(action.id, element); else buttons.current.delete(action.id) }}
            onClick={() => run(action)}>
            <span>{action.label}</span>
            {action.shortcut && <kbd>{action.shortcut}</kbd>}
          </button>)}
        </div>
      </section>
    ))}
  </div>

  if (mode === 'panel') return (
    <section className="workspace-tools-page" aria-labelledby="workspace-tools-title" onKeyDown={handleKey}>{content}</section>
  )

  return <dialog ref={dialog} className="workbench-dialog workspace-tools-dialog" aria-labelledby="workspace-tools-title"
    onClose={onClose} onKeyDown={handleKey}
    onClick={event => { if (event.target === event.currentTarget) close() }}>{content}</dialog>
}
