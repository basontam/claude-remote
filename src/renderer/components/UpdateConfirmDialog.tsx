import React, { useEffect, useMemo, useRef } from 'react'
import brandIcon from '../../../resources/icon-64.png?url'
import { formatReleaseDate, releaseHighlights } from '../utils/releaseNotes'

interface Props {
  open: boolean
  currentVersion: string
  version?: string
  releaseNotes?: string
  releaseDate?: string
  onCancel: () => void
  onConfirm: () => void
}

export default function UpdateConfirmDialog({
  open,
  currentVersion,
  version,
  releaseNotes,
  releaseDate,
  onCancel,
  onConfirm,
}: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const highlights = useMemo(() => releaseHighlights(releaseNotes), [releaseNotes])
  const dateLabel = useMemo(() => formatReleaseDate(releaseDate), [releaseDate])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (open) {
      if (!dialog.open) {
        try { dialog.showModal() } catch {}
      }
    } else if (dialog.open) {
      dialog.close()
    }
  }, [open])

  if (!open || !version) return null

  return (
    <dialog
      ref={dialogRef}
      className="workbench-dialog update-confirm-dialog"
      aria-labelledby="update-confirm-title"
      onCancel={e => {
        e.preventDefault()
        onCancel()
      }}
      onClick={e => {
        if (e.target === dialogRef.current) onCancel()
      }}
    >
      <div className="update-confirm-body">
        <header className="update-confirm-head">
          <img className="update-confirm-icon" src={brandIcon} alt="" draggable={false} />
          <div className="update-confirm-meta">
            <h2 id="update-confirm-title">发现新版本 v{version}</h2>
            <p>
              {currentVersion ? `当前版本 v${currentVersion}` : '准备升级到最新版本'}
              {dateLabel ? ` · 发布于 ${dateLabel}` : ''}
            </p>
          </div>
        </header>

        <div className="update-confirm-notes-frame">
          <div className="update-confirm-notes" role="region" aria-label="主要更新内容">
            <div className="update-confirm-notes-label">主要更新内容</div>
            {highlights.length > 0 ? (
              <ul className="update-confirm-highlights">
                {highlights.map(text => <li key={text}>{text}</li>)}
              </ul>
            ) : (
              <p className="update-confirm-fallback">暂未获取到此版本的更新摘要。</p>
            )}
            <a className="update-confirm-release-link"
              href={`https://github.com/basontam/claude-remote/releases/tag/v${encodeURIComponent(version)}`}
              onClick={event => {
                event.preventDefault()
                void window.ttmux.url.openExternal(event.currentTarget.href)
              }}>
              在 GitHub 查看完整说明
            </a>
          </div>
        </div>

        <footer className="handoff-actions handoff-dialog-actions"><span className="dialog-action-group">
          <button type="button" onClick={onCancel}>暂不更新</button>
          <button type="button" className="handoff-primary" autoFocus onClick={onConfirm}>确定更新</button></span>
        </footer>
      </div>
    </dialog>
  )
}
