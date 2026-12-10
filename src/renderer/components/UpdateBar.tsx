import React from 'react'
import { useAppUpdater } from '../utils/useAppUpdater'
import brandMark from '../../../resources/icon-64.png?url'

export default function UpdateBar() {
  const {
    status: state,
    version,
    progress,
    error,
    waitingIdle,
    dismissed,
    requestUpdate,
    startUpdate,
    installNow,
  } = useAppUpdater()

  if (state === 'idle' || dismissed) return null

  const ready = state === 'downloaded'
  const downloading = state === 'downloading'
  const label = state === 'available' ? `新版本 v${version}` : downloading ? '更新中' : ready ? '重启以更新' : state === 'error' ? '更新失败' : '正在重启'
  const meta = state === 'available' ? '更新' : downloading ? `${progress}%` : ready ? '↻' : state === 'error' ? '重试' : '…'
  const hint = ready && waitingIdle ? '任务结束后自动更新；点击立即重启' : state === 'error' ? error : undefined

  return (
    <div className="update-bar-slot">
      <button
        type="button"
        className="update-bar-pill"
        data-state={state}
        disabled={downloading || state === 'installing'}
        title={hint}
        aria-label={[label, downloading || state === 'error' ? meta : '', hint].filter(Boolean).join('，')}
        style={{ '--progress': `${downloading ? progress : ready ? 100 : 0}%` } as React.CSSProperties}
        onClick={() => {
          if (ready) void installNow(true)
          else if (state === 'available') requestUpdate()
          else if (state === 'error') void startUpdate()
        }}
      >
        {downloading && <span className="update-bar-wash" aria-hidden="true" />}
        <img src={brandMark} alt="" width="18" height="18" draggable={false} />
        <span className="update-bar-label">{label}</span>
        <span className="update-bar-meta">{meta}</span>
        {(downloading || ready) && <span className="update-bar-track" aria-hidden="true"><span /></span>}
      </button>
    </div>
  )
}
