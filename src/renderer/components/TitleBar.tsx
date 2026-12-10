import React from 'react'
import brandIcon from '../../../resources/icon-64.png?url'
import { useAppUpdater } from '../utils/useAppUpdater'
import UpdateConfirmDialog from './UpdateConfirmDialog'
import './TerminalWorkbench.css'

export default function TitleBar() {
  const updater = useAppUpdater()
  const showUpdatePill = !updater.dismissed && (
    updater.status === 'available' || updater.status === 'downloaded' ||
    updater.status === 'downloading' || updater.status === 'installing'
  )

  return <>
    <header className="desk-chrome">
      <span className="desk-mark-wrap"><img className="desk-mark" src={brandIcon} alt="" draggable={false}/></span>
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
            data-tone={updater.status === 'downloaded' ? 'ready' : 'available'}
            disabled={updater.status === 'downloading' || updater.status === 'installing'}
            title={
              updater.status === 'available'
                ? `发现新版本 v${updater.version}，点击查看主要更新内容`
                : updater.status === 'downloading'
                  ? `正在后台下载更新 v${updater.version}（${updater.progress}%）`
                  : updater.status === 'installing'
                    ? '正在关闭窗口并静默安装更新…'
                    : '安装包已就绪，点击立即关闭当前窗口并静默更新重启'
            }
            onClick={() => {
              if (updater.status === 'downloaded') void updater.installNow(true)
              else if (updater.status === 'available') updater.requestUpdate()
            }}
          >
            {updater.status === 'available' && `↓ 更新 v${updater.version}`}
            {updater.status === 'downloading' && `下载更新 ${updater.progress}%`}
            {updater.status === 'downloaded' && (updater.waitingIdle ? '空闲自动更新 · 立即重启' : `重启更新 v${updater.version}`)}
            {updater.status === 'installing' && '正在静默更新…'}
          </button>
        )}
        <div className="window-actions">
          <button aria-label="最小化" onClick={()=>window.ttmux.window.minimize()}>−</button>
          <button aria-label="最大化或还原" onClick={()=>window.ttmux.window.maximize()}>□</button>
          <button aria-label="关闭窗口" onClick={()=>window.ttmux.window.close()}>×</button>
        </div>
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
