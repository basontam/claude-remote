import React from 'react'
import { useAppUpdater } from '../utils/useAppUpdater'

function summaryLine(notes?: string): string {
  if (!notes) return ''
  const line = notes
    .split(/\r?\n/)
    .map(item => item.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').replace(/\*\*/g, '').trim())
    .find(item => item && !/^Claude Remote\b/i.test(item))
  return line || ''
}

export default function UpdateBar() {
  const {
    status: state,
    version,
    releaseNotes,
    error,
    waitingIdle,
    dismissed,
    requestUpdate,
    startUpdate,
    installNow,
    dismiss,
  } = useAppUpdater()

  if (state === 'idle' || dismissed) return null
  // 更新中由标题栏图标顺时针扇形动效与任务栏进度条承载，不再重复占侧栏卡片。
  if (state === 'downloading' || state === 'installing') return null

  const summary = summaryLine(releaseNotes)

  return (
    <div className="mx-2 mb-2 p-2 rounded-lg bg-accent/5 border border-accent/20 text-xs" role="region" aria-label="Claude Remote 更新">
      {/* 标题行 */}
      <div className="flex items-center justify-between gap-1">
        <div className="flex items-center gap-1.5 min-w-0">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-accent flex-shrink-0">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
          {state === 'available' && (
            <span className="text-text-primary truncate" title={`Claude Remote v${version} 可用`}>发现新版本 v{version}</span>
          )}
          {state === 'downloaded' && (
            <span className="text-text-primary truncate">
              {waitingIdle ? '已下载，空闲后将自动重启更新' : `v${version} 已就绪`}
            </span>
          )}
          {state === 'error' && (
            <span className="text-red-400 truncate" title={error}>更新失败 · {error}</span>
          )}
        </div>
        {(state === 'available' || state === 'error') && (
          <button onClick={dismiss} className="text-text-muted hover:text-text-primary flex-shrink-0" aria-label="稍后提醒">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        )}
      </div>

      {/* 更新说明 */}
      {state === 'available' && summary && (
        <div className="mt-1 text-[10px] text-text-placeholder truncate" title={summary}>{summary}</div>
      )}

      {/* 操作按钮 */}
      <div className="mt-1.5">
        {state === 'available' && (
          <button
            onClick={() => requestUpdate()}
            className="w-full py-1 text-[11px] font-medium bg-accent text-white rounded hover:bg-accent/80 transition-colors"
          >
            查看更新并升级
          </button>
        )}
        {state === 'downloaded' && (
          <button
            onClick={() => void installNow(true)}
            className="w-full py-1 text-[11px] font-medium bg-green-600 text-white rounded hover:bg-green-500 transition-colors"
          >
            立即关闭并更新
          </button>
        )}
        {state === 'error' && (
          <button
            onClick={() => void startUpdate()}
            className="w-full py-1 text-[11px] font-medium bg-surface-hover text-text-primary rounded hover:bg-border-subtle transition-colors"
          >
            重试更新
          </button>
        )}
      </div>
    </div>
  )
}
