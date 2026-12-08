import React from 'react'
import brandIcon from '../../../resources/icon-64.png?url'
import { useAppUpdater } from '../utils/useAppUpdater'
import AppIconUpdateOverlay from './AppIconUpdateOverlay'
import UpdateConfirmDialog from './UpdateConfirmDialog'
import './TerminalWorkbench.css'

export default function TitleBar({onConnect: _onConnect}: {onConnect?: () => void}) {
  const mac = /Mac/.test(navigator.platform)
  const updater = useAppUpdater()
  const iconUpdating = mac && (updater.status === 'downloading' || updater.status === 'installing')
  const showUpdatePill = !updater.dismissed && (
    updater.status === 'available' ||
    updater.status === 'downloaded' ||
    (!mac && (updater.status === 'downloading' || updater.status === 'installing'))
  )
  const iconTip = updater.status === 'installing'
    ? `v${updater.version || ''} 下载完成，正在静默更新…`
    : updater.status === 'downloading'
      ? `正在后台下载更新 v${updater.version || ''}（${updater.progress}%）`
      : undefined

  return <>
    <header className="desk-chrome">
      <span
        className="desk-mark-wrap"
        data-updating={iconUpdating ? 'true' : undefined}
        title={iconTip}
        aria-label={iconTip}
      >
        <img className="desk-mark" src={brandIcon} alt="" draggable={false}/>
        {iconUpdating && (
          <AppIconUpdateOverlay
            progress={updater.progress}
            installing={updater.status === 'installing'}
          />
        )}
      </span>
      <strong>Claude Remote</strong>
      <div className="desk-chrome-right">
        {updater.justUpdated && updater.status === 'idle' && (
          <button
            type="button"
            className="desk-update-pill"
            data-tone="done"
            title="点击关闭提示"
            onClick={() => void updater.dismissJustUpdated()}
          >
            ✓ 已更新至 v{updater.currentVersion}
          </button>
        )}
        {showUpdatePill && (
          <button
            type="button"
            className="desk-update-pill"
            data-tone={updater.status === 'installing' || updater.status === 'downloaded' ? 'ready' : 'available'}
            disabled={updater.status === 'downloading' || updater.status === 'installing'}
            title={
              updater.status === 'available'
                ? `发现新版本 v${updater.version}，点击查看主要更新内容`
                : updater.status === 'downloaded'
                  ? '安装包已就绪，点击立即关闭当前窗口并静默更新重启'
                  : '正在自动更新 Claude Remote'
            }
            onClick={() => {
              if (updater.status === 'downloaded') void updater.installNow(true)
              else if (updater.status === 'available') updater.requestUpdate()
            }}
          >
            {updater.status === 'available' && `↓ 更新 v${updater.version}`}
            {updater.status === 'downloading' && `更新下载中 ${updater.progress}%`}
            {updater.status === 'downloaded' && (updater.waitingIdle ? '空闲自动更新 · 立即重启' : `重启更新 v${updater.version}`)}
            {updater.status === 'installing' && '正在静默更新…'}
          </button>
        )}
        {!mac && <div className="window-actions">
          <button aria-label="最小化" onClick={()=>window.ttmux.window.minimize()}>−</button>
          <button aria-label="最大化或还原" onClick={()=>window.ttmux.window.maximize()}>□</button>
          <button aria-label="关闭窗口" onClick={()=>window.ttmux.window.close()}>×</button>
        </div>}
      </div>
    </header>
    <UpdateConfirmDialog
      open={updater.confirmOpen}
      currentVersion={updater.currentVersion}
      version={updater.version}
      releaseNotes={updater.releaseNotes}
      releaseDate={updater.releaseDate}
      onCancel={updater.closeConfirm}
      onConfirm={() => void updater.confirmUpdate()}
    />
  </>
}
