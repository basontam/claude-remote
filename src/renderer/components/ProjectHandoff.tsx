import React, { useLayoutEffect, useRef, useState } from 'react'
import type { RemoteBinding } from '../../shared/remoteWorkspace'
import { handoffKey, handoffNote } from '../utils/projectHandoff'

export default function ProjectHandoff({ remote, paneId, connected }: { remote: RemoteBinding; paneId: number; connected: boolean }) {
  const [initial] = useState(() => handoffNote(remote))
  const [savedNote, setSavedNote] = useState<string>()
  const [draft, setDraft] = useState('')
  const [mode, setMode] = useState<'edit' | 'preview' | null>(null)
  const [selectionNotice, setSelectionNotice] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const note = savedNote ?? initial.note
  const editing = mode === 'edit'

  useLayoutEffect(() => {
    if (mode && !dialog.current?.open) dialog.current?.showModal()
  }, [mode])

  function openEditor(text: string) {
    setDraft(text)
    setSelectionNotice(false)
    setMode('edit')
  }

  function readSelection() {
    const detail = { paneId, text: '' }
    window.dispatchEvent(new CustomEvent('ttmux:selected-text', { detail }))
    setSelectionNotice(!detail.text)
    if (detail.text) setDraft(current => current ? current + '\n' + detail.text : detail.text)
  }

  function save() {
    localStorage.setItem(handoffKey(remote), draft)
    setSavedNote(draft)
    dialog.current?.close()
  }

  function insert() {
    if (!connected || !note.trim()) return
    window.dispatchEvent(new CustomEvent('ttmux:draft', { detail: { paneId, text: note } }))
    dialog.current?.close()
  }

  return <section className="handoff-record">
    <h3>上次交接</h3>
    <p className={note.trim() ? 'line-clamp-3 whitespace-pre-wrap break-words' : 'text-text-muted'}>
      {note.trim() ? note : '暂无交接记录'}
    </p>
    <div className="handoff-actions">
      <button disabled={!note.trim()} onClick={() => setMode('preview')}>预览交接摘要</button>
      <button onClick={() => openEditor(note)}>记录交接</button>
      {initial.legacy && !note && savedNote === undefined && (
        <button title={initial.origin} onClick={() => openEditor(initial.legacy!)}>从旧记录导入</button>
      )}
    </div>
    {mode && <dialog ref={dialog} className="workbench-dialog handoff-dialog" aria-labelledby="handoff-dialog-title"
      onClose={() => setMode(null)} onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close() }}>
      <div className="handoff-dialog-body">
        <h2 id="handoff-dialog-title">{editing ? '记录项目交接' : '交接摘要'}</h2>
        {editing ? <>
          <label htmlFor="handoff-draft">已做、下一步与验证方法</label>
          <textarea id="handoff-draft" rows={5} value={draft}
            onChange={event => setDraft(event.currentTarget.value)} autoFocus />
          <div className="handoff-actions">
            <button onClick={readSelection}>取终端选区</button>
            {selectionNotice && <span role="status">请先在终端模式中选中文字</span>}
          </div>
        </> : <>
          <p className="handoff-summary" tabIndex={0}>{note}</p>
          {!connected && <p className="text-text-muted text-sm">接回会话后可插入草稿。</p>}
        </>}
        <div className="handoff-actions handoff-dialog-actions"><span className="dialog-action-group">
          <button onClick={() => dialog.current?.close()}>{editing ? '取消' : '关闭'}</button>
          {editing
            ? <button className="handoff-primary" onClick={save}>保存交接</button>
            : <button className="handoff-primary" disabled={!connected} onClick={insert}>插入会话草稿</button>}</span>
        </div>
      </div>
    </dialog>}
  </section>
}
