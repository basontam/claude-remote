import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { errorText, hasSessionConversation, sessionPreviewLine, sessionSubtitle, type RemoteSessionCandidate } from './SyncWorkbenchData'
export type { RemoteSessionCandidate } from './SyncWorkbenchData'
import { OptionalDirectoryBinding } from './DirectoryPairFields'
import { normalizedDirectoryPair, type Pair } from './SyncWorkbenchData'
import Icon from './WorkbenchIcon'
import './RemoteSessionPopover.css'

interface Props {
  host: string
  anchor: React.RefObject<HTMLButtonElement | null>
  loadSessions: (host: string) => Promise<RemoteSessionCandidate[]>
  onCreate: (host: string, name?: string, pair?: Pair) => Promise<void>
  onRestore: (host: string, session: RemoteSessionCandidate) => Promise<void>
  onCancel: () => void
}

type Feedback = { message: string; failed?: boolean }

const recentSessionsByHost = new Map<string, RemoteSessionCandidate[]>()

function outsideDialog(event: React.MouseEvent<HTMLDialogElement>) {
  if (event.target !== event.currentTarget) return false
  const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
  return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom
}

function activity(session: RemoteSessionCandidate) {
  if (session.activityText) return session.activityText
  const stamp = Date.parse(session.lastModifiedUtc || '')
  if (!Number.isFinite(stamp) || stamp <= 0) return '活动时间未知'
  return new Date(stamp).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

export default function RemoteSessionPopover({ host, anchor, loadSessions, onCreate, onRestore, onCancel }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [mode, setMode] = useState<'create' | 'restore'>('create')
  const [name, setName] = useState('')
  const [pair, setPair] = useState<Pair | null>(null)
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const [revision, retry] = useState(0)
  const [listing, setListing] = useState<{ host: string; revision: number; sessions?: RemoteSessionCandidate[]; error?: string } | undefined>(() => {
    const cached = host ? recentSessionsByHost.get(host) : undefined
    return cached ? { host, revision: 0, sessions: cached } : undefined
  })
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const mounted = useRef(true)
  const [feedback, setFeedback] = useState<Feedback>()
  const outsidePress = useRef(false)
  const outsideRelease = useRef(false)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (host) void window.ttmux?.remote?.warmup?.(host)
  }, [host])

  useLayoutEffect(() => {
    const panel = dialog.current!
    const button = anchor.current!
    panel.showModal()
    function position() {
      const rect = button.getBoundingClientRect()
      const { width, height } = panel.getBoundingClientRect()
      const left = Math.max(10, Math.min(rect.right + 12, window.innerWidth - width - 10))
      const top = Math.max(10, Math.min(rect.top + rect.height / 2 - 36, window.innerHeight - height - 10))
      panel.style.left = `${left}px`
      panel.style.top = `${top}px`
      panel.style.setProperty('--tip-y', `${Math.max(14, Math.min(height - 14, rect.top + rect.height / 2 - top))}px`)
      panel.dataset.arrow = String(left >= rect.right)
    }
    position()
    const observer = new ResizeObserver(position)
    observer.observe(button)
    observer.observe(panel)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      panel.close()
    }
  }, [anchor])

  useEffect(() => {
    if (!host) return
    let active = true
    const cached = recentSessionsByHost.get(host)
    if (cached && revision === 0) {
      setListing(prev => (prev?.host === host && prev.sessions ? prev : { host, revision, sessions: cached }))
    }
    void loadSessions(host).then(sessions => {
      recentSessionsByHost.set(host, sessions)
      if (active) setListing({ host, revision, sessions })
    }, error => {
      if (active) setListing(prev => (prev?.host === host && prev.sessions?.length && revision === 0 ? prev : { host, revision, error: errorText(error) }))
    })
    return () => { active = false }
  }, [host, loadSessions, revision])

  const currentList = listing?.host === host && listing.revision === revision ? listing : undefined
  const needle = query.trim().toLowerCase()
  const sessions = (currentList?.sessions || []).filter(hasSessionConversation)
  const visible = sessions.filter(s => [s.titleText, s.displayName, s.workingDirectory, s.id, s.summary, s.excerpt]
    .some(value => value?.toLowerCase().includes(needle)))
  const selected = visible.find(s => s.id === selectedId)
  const canConfirm = !!host && !busy && (!feedback || feedback.failed) && (mode === 'create' ? !pair || !!(pair.local.trim() && pair.remote.trim()) : !!selected)

  async function confirm() {
    if (submitting.current || !canConfirm) return
    submitting.current = true
    setBusy(true)
    setFeedback(undefined)
    try {
      if (mode === 'create') await onCreate(host, name.trim() || undefined, pair ? normalizedDirectoryPair(pair) : undefined)
      else if (selected) await onRestore(host, selected)
      if (mounted.current) onCancel()
    } catch (error) {
      if (mounted.current) setFeedback({ failed: true, message: errorText(error) })
    } finally {
      submitting.current = false
      if (mounted.current) setBusy(false)
    }
  }

  return <dialog ref={dialog} className="remote-session-popover" data-binding={mode === 'create' && !!pair} aria-label="远端会话" aria-modal="true"
    onCancel={e => e.preventDefault()}
    onPointerDownCapture={e => { outsidePress.current = e.isPrimary && e.button === 0 && outsideDialog(e); outsideRelease.current = false }}
    onPointerUpCapture={e => { outsideRelease.current = e.isPrimary && e.button === 0 && outsideDialog(e) }}
    onPointerCancel={() => { outsidePress.current = false }}
    onClick={e => {
      if (!busy && outsidePress.current && outsideRelease.current && e.detail > 0 && outsideDialog(e)) onCancel()
      outsidePress.current = outsideRelease.current = false
    }}>
    <div className="remote-session-body">
      <div className="remote-session-modes" role="group" aria-label="会话操作">
        {(['create', 'restore'] as const).map(item => <button key={item} type="button" disabled={busy} aria-pressed={mode === item}
          onClick={() => { if (mode !== item) { setMode(item); setFeedback(undefined) } }}>{item === 'create' ? '新建会话' : '恢复会话'}</button>)}
      </div>
      <h3>{host ? (mode === 'create' ? `在 ${host} 新建会话` : `从 ${host} 恢复 Claude 会话`) : '尚未选择 SSH 主机'}</h3>
      {!host ? <p className="remote-session-empty">请先在远端工作区选择本机 SSH 配置中的主机。</p>
      : mode === 'create' ? <><label className="remote-session-field">会话名称 <span>（可选）</span>
        <input value={name} placeholder="使用默认名称" disabled={busy}
          onChange={e => { setName(e.target.value); setFeedback(undefined) }}
          onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); void confirm() } }}/></label>
        <OptionalDirectoryBinding host={host} pair={pair} setPair={setPair} disabled={busy}/></>
      : <>
        <input className="remote-session-search" type="search" aria-label="搜索远端 Claude 会话" placeholder="搜索会话名称、目录或 Session ID"
          value={query} disabled={busy} onChange={e => setQuery(e.target.value)}/>
        {!currentList ? <p className="remote-session-empty" role="status">正在读取会话…</p>
        : currentList.error ? <div className="remote-session-empty" role="alert">{currentList.error} <button onClick={() => retry(n => n + 1)}>重试</button></div>
        : !visible.length ? <p className="remote-session-empty" role="status">{needle ? '没有匹配的会话' : '此主机没有可恢复的 Claude 会话'}</p>
        : <div className="remote-session-list" role="radiogroup" aria-label="选择 Claude 会话">
          {visible.map(s => {
            const preview = sessionPreviewLine(s)
            return <label key={s.id} className="remote-session-option" title={[s.titleText || s.displayName, preview, s.workingDirectory, s.id].filter(Boolean).join('\n')}>
              <input type="radio" name="remote-claude-session" value={s.id} checked={selectedId === s.id} disabled={busy}
                onChange={() => { setSelectedId(s.id); setFeedback(undefined) }}/>
              <Icon name="term"/>
              <span className="remote-session-description"><strong>{s.titleText || s.displayName}</strong><small>{sessionSubtitle(s)}</small></span>
              <time dateTime={s.lastModifiedUtc} aria-label={'最后活动时间 '+activity(s)}>{activity(s)}</time>
            </label>
          })}
        </div>}
      </>}
    </div>
    <footer className="remote-session-footer">
      {feedback && <p className="remote-session-result" role={feedback.failed ? 'alert' : 'status'}>{feedback.message}</p>}
      <span className="dialog-action-group"><button type="button" disabled={busy} onClick={onCancel}>取消</button>
      <button type="button" className="remote-session-confirm" disabled={!canConfirm} aria-busy={busy} onClick={() => void confirm()}>
        {busy ? (mode === 'create' ? '正在新建…' : '正在恢复…') : (mode === 'create' ? '确认新建' : '确认恢复')}</button></span>
    </footer>
  </dialog>
}
