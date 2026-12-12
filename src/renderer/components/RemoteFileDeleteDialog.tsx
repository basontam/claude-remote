import React, {useEffect, useId, useRef, useState} from 'react'
import Icon from './WorkbenchIcon'
import './RemoteFilesPane.css'
import {remoteFileError} from '../utils/implicitPath'

export default function RemoteFileDeleteDialog({name,parent,close,remove}:{
  name:string; parent:string; close:()=>void; remove:()=>Promise<void>
}) {
  const panel=useRef<HTMLDialogElement>(null)
  const cancel=useRef<HTMLButtonElement>(null)
  const heading=useId(), description=useId()
  const [busy,setBusy]=useState(false), [error,setError]=useState('')
  useEffect(()=>{
    const dialog=panel.current!
    dialog.showModal()
    cancel.current?.focus()
    return ()=>dialog.close()
  },[])
  async function confirm(){
    if(busy)return
    setBusy(true)
    try { await remove(); close() }
    catch(e){ setError(remoteFileError(e)); setBusy(false) }
  }
  return <dialog ref={panel} className="remote-file-dialog file-delete-dialog" role="alertdialog"
    aria-labelledby={heading} aria-describedby={description} onKeyDown={e=>e.stopPropagation()}
    onCancel={e=>{e.preventDefault();if(!busy)close()}}>
    <h3 id={heading}><Icon name="trash"/>删除远端文件？</h3>
    <div id={description}><strong>{name}</strong><p>{parent}</p><p>删除后无法恢复。</p></div>
    {error && <p role="alert">{error}</p>}
    <footer><span className="dialog-action-group">
      <button type="button" ref={cancel} autoFocus disabled={busy} onClick={close}>取消</button>
      <button type="button" className="danger" disabled={busy} onClick={()=>void confirm()}>{busy?'正在删除…':'删除文件'}</button>
    </span></footer>
  </dialog>
}
