import React, { useEffect, useId, useRef, useState } from 'react'
import { blank, errorText, type Pair } from './SyncWorkbenchData'
import './DirectoryPairFields.css'

type Folder = { path: string; parent: string; children: string[] }
type Props = {
  host: string
  value: Pair
  onChange: (field: keyof Pair, path: string) => void
  disabled?: boolean
}

function RemoteFolderPicker({ host, initial, choose, close }: {
  host: string; initial: string; choose: (path: string) => void; close: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [location, navigate] = useState({ path: initial })
  const [folder, setFolder] = useState<Folder>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    const panel = dialog.current!
    panel.showModal()
    return () => panel.close()
  }, [])
  useEffect(() => {
    let active = true
    setLoading(true)
    setError('')
    window.ttmux.workbench.request({ op: 'folders', host, path: location.path })
      .then((next: Folder) => { if (active) setFolder(next) })
      .catch(e => { if (active) setError(errorText(e)) })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [host, location])
  return <dialog ref={dialog} className="directory-picker" aria-label="选择远端目录"
    onCancel={e => { e.preventDefault(); e.stopPropagation(); close() }}
    onKeyDown={e => e.stopPropagation()}>
    <h3>选择远端目录</h3>
    <p><b>{host}</b> · {folder?.path || location.path}</p>
    {loading && <p role="status">正在读取目录…</p>}
    {error && <p role="alert">{error} <button type="button" onClick={() => navigate({ ...location })}>重试</button></p>}
    {folder && <div className="directory-children">
      <button type="button" disabled={loading || folder.parent === folder.path} onClick={() => navigate({ path: folder.parent })}>上一级</button>
      {folder.children.map(name => <button type="button" key={name} disabled={loading}
        onClick={() => navigate({ path: folder.path.replace(/\/$/, '') + '/' + name })}>{name}</button>)}
    </div>}
    <footer><span className="dialog-action-group">
      <button type="button" onClick={close}>取消</button>
      <button type="button" disabled={loading || !folder || !!error} onClick={() => folder && choose(folder.path)}>选择此目录</button>
    </span></footer>
  </dialog>
}

export function DirectoryPairFields({ host, value, onChange, disabled }: Props) {
  const id = useId()
  const [remoteOpen, setRemoteOpen] = useState(false)
  const [error, setError] = useState('')
  const active = useRef(false)
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  async function browseLocal() {
    setError('')
    try {
      const path = await window.ttmux.workbench.folder()
      if (active.current && path) onChange('local', path)
    } catch (e) { if (active.current) setError(errorText(e)) }
  }
  return <>
    <div className="directory-pair-fields">
      {(['local', 'remote'] as const).map(field => <React.Fragment key={field}>
        <label htmlFor={id + field}>{field === 'local' ? '本地路径' : '远端路径'}</label>
        <input id={id + field} value={value[field]} disabled={disabled} placeholder={field === 'local' ? '本地绝对路径' : '远端绝对路径'}
          onChange={e => onChange(field, e.target.value)}/>
        <button type="button" disabled={disabled || (field === 'remote' && !host)} onClick={field === 'local' ? browseLocal : () => setRemoteOpen(true)}>
          {field === 'local' ? '浏览本地' : '浏览远端'}</button>
      </React.Fragment>)}
    </div>
    {error && <p role="alert">{error}</p>}
    {remoteOpen && <RemoteFolderPicker host={host} initial={value.remote.trim()} close={() => setRemoteOpen(false)}
      choose={path => { onChange('remote', path); setRemoteOpen(false) }}/>}
  </>
}

export function OptionalDirectoryBinding({ host, pair, setPair, disabled }: {
  host: string; pair: Pair | null; setPair: React.Dispatch<React.SetStateAction<Pair | null>>; disabled: boolean
}) {
  return <section className="optional-directory-binding">
    <label className="directory-binding-toggle">绑定同步目录
      <input type="checkbox" role="switch" checked={!!pair} disabled={disabled} onChange={e => setPair(e.target.checked ? { ...blank } : null)}/>
    </label>
    {pair && <DirectoryPairFields host={host} value={pair} disabled={disabled}
      onChange={(field, path) => setPair(current => current && { ...current, [field]: path })}/>}
  </section>
}
