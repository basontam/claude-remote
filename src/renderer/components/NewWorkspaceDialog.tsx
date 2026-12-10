import { OptionalDirectoryBinding } from './DirectoryPairFields'
import { normalizedDirectoryPair, type Pair } from './SyncWorkbenchData'
import { newRemoteSession } from '../utils/newRemoteSession'
import React, { useEffect, useRef, useState } from 'react'
import { binding, type RemoteBinding } from '../../shared/remoteWorkspace'

interface Props {
  defaultName: string
  currentHost?: string
  remoteOnly?: boolean
  onConfirm: (name?: string, remote?: RemoteBinding, freshLaunch?: { title?: string; directory?: string }, pair?: Pair) => void
  onCancel: () => void
}

type Preference = 'ask' | 'always' | 'never'

export default function NewWorkspaceDialog({ defaultName, currentHost, remoteOnly = false, onConfirm, onCancel }: Props) {
  const [value, setValue] = useState('')
  const [host, setHost] = useState(currentHost || '')
  const [pair, setPair] = useState<Pair | null>(null)
  const [existing, setExisting] = useState(false)
  const [session, setSession] = useState('')
  const [savedPreference, setPreference] = useState<Preference>('ask')
  const preference = remoteOnly ? 'always' : savedPreference
  const [choosing, setChoosing] = useState(false)
  const [remember, setRemember] = useState(false)
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submitting = useRef(false)
  const [id] = useState(() => crypto.randomUUID())
  const name = value.trim() || defaultName

  useEffect(() => {
    let mounted = true
    window.ttmux.config.load().then(config => {
      if (!mounted) return
      if (config.newSessionClaude === 'always' || config.newSessionClaude === 'never') setPreference(config.newSessionClaude)
      let selected = ''
      try { selected = JSON.parse(localStorage.getItem('ttmux.workbench.v1') || '{}').host } catch {}
      setHost(currentHost || selected || config.newSessionHost || '')
    }).catch(() => {}).finally(() => { if (mounted) setReady(true) })
    return () => { mounted = false }
  }, [currentHost])

  async function finish(open: boolean) {
    if (submitting.current || !ready) return
    setError('')
    submitting.current = true
    setBusy(true)
    try {
      let remote: RemoteBinding | undefined
      let freshLaunch: { title?: string; directory?: string } | undefined
      const bindingPair = open && !existing && pair ? normalizedDirectoryPair(pair) : undefined
      if (existing) remote = binding({ host: host.trim(), session: session.trim() })
      else if (open) {
        const trimmedHost = host.trim()
        if (!trimmedHost) throw Error('请输入 SSH 主机或别名')
        const created = await newRemoteSession(trimmedHost, id, name)
        remote = created.remote
        freshLaunch = created.freshLaunch
      }
      const prefs = {
        ...(choosing && remember ? { newSessionClaude: open ? 'always' : 'never' } : {}),
        ...(open ? { newSessionHost: host.trim() } : {}),
      }
      if (Object.keys(prefs).length) await window.ttmux.config.save(prefs)
      onConfirm(value.trim() || (existing ? session.trim() : defaultName), remote, freshLaunch, bindingPair)
    } catch (e) {
      setError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : String(e))
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  const input = 'block mt-1 w-full px-3 py-2 bg-term-bg text-text-primary rounded-lg border border-border'
  const showHost = choosing || existing || preference === 'always'
  const cancel = () => { if (!submitting.current) onCancel() }
  const submit = () => {
    if (existing || preference !== 'ask' || choosing) void finish(!existing && (choosing || preference === 'always'))
    else { setChoosing(true); setError('') }
  }

  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40" onClick={cancel}>
    <form role="dialog" aria-modal="true" aria-labelledby="new-session-title"
      data-choosing={choosing} data-binding={showHost && !existing && !!pair} className="new-workspace-dialog w-96 p-5 rounded-xl border border-border-subtle shadow-2xl bg-sidebar-bg text-text-primary text-sm"
      onClick={e => e.stopPropagation()} onKeyDown={e => { if (e.key === 'Escape') cancel() }}
      onSubmit={e => { e.preventDefault(); if (ready && !busy) submit() }}>
      <h3 id="new-session-title" className="font-semibold text-base mb-3">{remoteOnly ? '新建远端会话' : choosing ? '在远端容器中打开 Claude？' : '新建会话'}</h3>
      {choosing ? <p className="text-text-muted mb-3">为「{name}」启动新的 Claude Code 会话。</p> :
        <label>会话名称<input autoFocus value={value} maxLength={120} placeholder={defaultName} className={input} disabled={busy}
          onChange={e => setValue(e.target.value)}/></label>}
      {showHost && <label className="block mt-3">SSH 主机<input value={host} disabled={busy || !ready} className={input}
        placeholder="SSH 配置中的主机别名" onChange={e => { setHost(e.target.value); setPair(null) }}/></label>}
      {existing && <label className="block mt-3">tmux 会话名<input value={session} className={input} onChange={e => setSession(e.target.value)}/></label>}
      <label className="flex items-center gap-2 my-3 text-text-muted">
        {choosing ? <><input type="checkbox" disabled={busy} checked={remember} onChange={e => setRemember(e.target.checked)}/>不再询问</> :
        <><input type="checkbox" checked={existing} disabled={busy} onChange={e => setExisting(e.target.checked)}/>接回已有远端 tmux</>}
      </label>
      {showHost && !existing && <OptionalDirectoryBinding host={host.trim()} pair={pair} setPair={setPair} disabled={busy || !ready}/>}
      {error && <p role="alert" className="my-2 text-red-500">{error}</p>}
      {busy && <p role="status" className="text-text-muted">正在建立会话…</p>}
      <div className="flex justify-end items-center gap-2 mt-4"><span className="dialog-action-group">
        <button type="button" disabled={busy} onClick={cancel} className="px-2 py-1.5 text-text-muted">取消</button>
        {choosing && <button type="button" disabled={busy} onClick={() => void finish(false)} className="px-3 py-1.5 border border-border rounded-md">否，仅打开终端</button>}
        <button disabled={busy || !ready || (showHost && !existing && !!pair && !(pair.local.trim() && pair.remote.trim()))} type="submit" className="px-3 py-1.5 bg-surface border border-border rounded-md font-semibold">
          {choosing ? '是，打开 Claude' : existing ? '接回会话' : preference === 'ask' ? '下一步' : preference === 'always' ? '创建并打开 Claude' : '创建终端'}
        </button>
      </span></div>
    </form>
  </div>
}
