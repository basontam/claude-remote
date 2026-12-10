import React, { useState } from 'react'
import { useAppUpdater } from '../utils/useAppUpdater'

export default function ClientUpdateCard() {
  const updater = useAppUpdater()
  const [checking, setChecking] = useState(false)
  const [feedback, setFeedback] = useState('')
  const { currentVersion, version, status, autoCheck } = updater
  const ready = status === 'downloaded'
  const busy = status === 'downloading' || status === 'installing'
  const hasAction = !!version && (status === 'available' || ready || status === 'error')
  const checkedAt = autoCheck && new Date(autoCheck.completedAt).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  })

  async function check() {
    setChecking(true)
    setFeedback('')
    try {
      const result = await window.ttmux.updater.check()
      if (result.status === 'up-to-date') setFeedback('已是最新版本')
      else if (result.status === 'error') setFeedback(result.message || '检查失败，请重试')
    } catch {
      setFeedback('检查失败，请重试')
    } finally {
      setChecking(false)
    }
  }

  const detail = status === 'downloading' ? `正在后台下载 v${version}（${updater.progress}%）`
    : ready ? (updater.waitingIdle ? '已下载，等待任务结束后重启。' : '已下载，正在准备更新。')
    : status === 'installing' ? '正在安装，即将重启。'
    : status === 'error' ? updater.error : feedback

  return <div className="client-update-card">
    <div className="client-update-heading">
      <strong>客户端更新</strong>
      <div>{currentVersion && `当前 v${currentVersion}`}{version && `，可更新至 v${version}`}</div>
      {status === 'downloading' && <progress className="settings-update-progress" aria-label="安装包下载进度" max={100} value={updater.progress}/>}
      {detail && <span role="status">{detail}</span>}
    </div>
    <div className="client-update-footer">
      <span>{autoCheck ? `上次自动检查：${checkedAt}${autoCheck.failed ? '（失败）' : ''}` : '等待首次自动检查'}</span>
      <div className="settings-control client-update-actions dialog-action-group">
        <button type="button" disabled={checking || busy || ready} onClick={check}>{checking ? '检查中…' : '检查更新'}</button>
        {hasAction && <button type="button" className="update-primary" disabled={checking}
          onClick={() => {
            setFeedback('')
            if (ready) void updater.installNow(true)
            else if (status === 'available') updater.requestUpdate()
            else void updater.startUpdate()
          }}>
          {ready ? '立即重启更新' : status === 'available' ? '更新客户端' : '重试更新'}
        </button>}
      </div>
    </div>
  </div>
}
