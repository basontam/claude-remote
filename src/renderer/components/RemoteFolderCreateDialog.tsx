import React, { useEffect, useId, useRef, useState } from 'react'
import {remoteFileError} from '../utils/implicitPath'
import './RemoteFilesPane.css'

export default function RemoteFolderCreateDialog({ host, parent, create, close }: {
  host: string; parent: string; create: (name: string) => Promise<void>; close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useId()
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const panel = dialog.current!
    panel.showModal()
    return () => panel.close()
  }, [])
  async function submit() {
    if (!name.trim() || busy) return
    setBusy(true)
    setError('')
    try { await create(name); close() }
    catch (e) { setError(remoteFileError(e)) }
    finally { setBusy(false) }
  }
  return <dialog className="remote-file-dialog" ref={dialog} aria-labelledby={heading}
    onCancel={e => { e.preventDefault(); e.stopPropagation(); if (!busy) close() }}
    onClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
    <h3 id={heading}>新建文件夹</h3>
    <p><b>{host}</b> · {parent}</p>
    <label className="remote-file-dialog-name">文件夹名称
      <input autoFocus value={name} disabled={busy} onChange={e => { setName(e.target.value); setError('') }}
        onKeyDown={e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
            e.preventDefault()
            void submit()
          }
        }}/>
    </label>
    {error && <p role="alert">{error}</p>}
    <footer><span className="dialog-action-group">
      <button type="button" disabled={busy} onClick={close}>取消</button>
      <button type="button" disabled={busy || !name.trim()} onClick={() => void submit()}>{busy ? '创建中…' : '创建'}</button>
    </span></footer>
  </dialog>
}
