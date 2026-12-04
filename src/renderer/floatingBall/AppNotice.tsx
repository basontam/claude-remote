import React, { useEffect, useState } from 'react'
import WorkbenchIcon from '../components/WorkbenchIcon'
import type { BallEventLike } from './useBallStateMachine'

export function messageSource(event: BallEventLike) {
  return event.project || (event.paneId > 0 ? '窗格 ' + event.paneId : event.agent || '工作台')
}

export function AppNotice() {
  const [notice, setNotice] = useState<{event: BallEventLike; dark: boolean}>()
  const api = (window as any).ballNotice
  useEffect(() => {
    api.subscribe(setNotice)
    void api.read().then((initial: typeof notice) => { if (initial) setNotice(current => current || initial) })
  }, [])
  if (!notice) return null
  const {event, dark} = notice
  return <aside className="ball-card app-notice" data-dark={dark} aria-label="应用通知">
    <button className="notice-open" onClick={() => api.action('open', event.id)}>
      <i aria-hidden="true">{event.type === 'done' ? '✓' : <WorkbenchIcon name="term"/>}</i>
      <span><small>Claude Remote · {messageSource(event)}</small><strong>{event.title}</strong><span>{event.detail}</span></span>
    </button>
    <button className="notice-close" aria-label="关闭通知" onClick={() => api.action('close', event.id)}>×</button>
  </aside>
}
