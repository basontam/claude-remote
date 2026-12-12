import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { DirectoryPairFields } from './DirectoryPairFields'
import { RecordSheet } from './SyncWorkbenchRecords'
import { blank, errorText, normalizedDirectoryPair, type Address, type Detail, type Direction, type Pair, type Receipt } from './SyncWorkbenchData'
import Icon from './WorkbenchIcon'
import './SessionDirectorySync.css'

interface Props {
  address: Address
  activeLabel: string
  fraction?: number
  busy: boolean
  progressView: React.ReactNode
  preview: React.ReactNode
  latest?: Receipt
  loadDetail: (row: Receipt) => Promise<Detail | undefined>
  inspect: (direction: Direction) => void
  cancel: () => void
  cancelling: boolean
  failure?: string
  retry: () => void
  dismissFailure: () => void
  bind: (pair: Pair) => void
}

export default function SessionDirectorySync(props: Props) {
  const { address, activeLabel, fraction, busy, progressView, preview, latest } = props
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<Pair | null>(null)
  const [record, setRecord] = useState<Receipt>()
  const [detail, setDetail] = useState<Detail>()
  const [error, setError] = useState('')
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const id = useId()
  useEffect(() => {
    setEditing(null)
    setRecord(undefined)
    setError('')
  }, [address.local, address.remote])

  const bound = !!(address.local && address.remote)
  const percent = fraction === undefined ? '' : Math.round(fraction * 100) + '%'
  useEffect(() => {
    if (!record) return
    let active = true
    setDetail(undefined)
    props.loadDetail(record).then(value => { if (active) setDetail(value) })
      .catch(e => { if (active) setError(errorText(e)) })
    return () => { active = false }
  }, [record, props.loadDetail])

  // 将弹层挂到文档根部，避免被终端和工具栏裁切。
  useLayoutEffect(() => {
    if (!open) return
    const trigger = button.current!, popup = panel.current!
    function position() {
      const r = trigger.getBoundingClientRect(), center = r.left + r.width / 2
      const left = Math.max(8, Math.min(center - popup.offsetWidth / 2, window.innerWidth - 8 - popup.offsetWidth))
      for (const [name, px] of [['left', left], ['top', r.bottom + 8], ['--tip', center - left - popup.clientLeft]] as const) {
        const value = px + 'px'
        if (popup.style.getPropertyValue(name) !== value) popup.style.setProperty(name, value)
      }
    }
    const observer = new ResizeObserver(position)
    for (const node of [trigger, popup, trigger.closest('.terminal-command'), trigger.closest('.terminal-actions')]) {
      if (node) observer.observe(node)
    }
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    position()
    popup.focus({ preventScroll: true })
    function outside(event: MouseEvent) {
      const path = event.composedPath()
      if (!path.includes(trigger) && !path.includes(popup)) setOpen(false)
    }
    document.addEventListener('click', outside, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      document.removeEventListener('click', outside, true)
    }
  }, [open])

  function panelBody() {
    if (progressView) return <>{progressView}<footer><span className="dialog-action-group">
      <button className="directory-sync-cancel" disabled={props.cancelling} onClick={props.cancel}>取消操作</button>
      <button onClick={() => { setOpen(false); button.current?.focus() }}>收起</button>
    </span></footer></>
    if (preview) return preview
    if (props.failure) return <>
      <p role="alert">{props.failure}</p>
      {/占用|共享冲突|another process/i.test(props.failure) && <p>请关闭正在编辑或预览上述文件的应用，再重新预览。</p>}
      <footer><span className="dialog-action-group">
        <button onClick={props.dismissFailure}>关闭</button>
        <button disabled={busy} onClick={props.retry}>重新预览</button>
      </span></footer>
    </>
    if (record) return <RecordSheet inline row={record} detail={detail} close={() => { setRecord(undefined); setError('') }}/>
    if (editing) return <>
      <DirectoryPairFields host={address.host} value={editing} disabled={busy}
        onChange={(field, path) => setEditing(current => current && { ...current, [field]: path })}/>
      <footer><span className="dialog-action-group">
        <button onClick={() => { setEditing(null); setError('') }}>取消</button>
        <button disabled={busy || !editing.local.trim() || !editing.remote.trim()} onClick={() => {
          try { props.bind(normalizedDirectoryPair(editing)); setEditing(null); setError('') } catch (e) { setError(errorText(e)) }
        }}>保存目录</button>
      </span></footer>
    </>
    if (!bound) return <button disabled={busy} onClick={() => setEditing({ ...blank })}>绑定同步目录</button>
    return <>
      <dl><dt>本地</dt><dd>{address.local}</dd><dt>远端</dt><dd>{address.remote}</dd></dl>
      {(['upload', 'download'] as const).map(direction => {
        const upload = direction === 'upload'
        return <button key={direction} className="directory-sync-row" disabled={busy} onClick={() => { setError(''); props.inspect(direction) }}>
          <Icon name={upload ? 'up' : 'down'}/><span><b>{upload ? '上传到远端' : '下载到本地'}</b>
            <small>{upload ? '本地 → ' + address.host : address.host + ' → 本地'}</small></span><span aria-hidden="true">›</span>
        </button>
      })}
      <button disabled={busy} onClick={() => setEditing({ local: address.local, remote: address.remote })}>编辑目录</button>
      {latest && <button className="directory-sync-record" onClick={() => { setDetail(undefined); setRecord(latest) }}>
        {latest.direction === 'upload' ? '上传' : '下载'}{latest.result} · 查看详情 ›</button>}
    </>
  }

  return <>
    <button ref={button} type="button" className="directory-sync-trigger" aria-label="同步" aria-description={activeLabel ? activeLabel + percent : undefined} aria-haspopup="dialog"
      aria-expanded={open} aria-controls={open ? id : undefined} title={activeLabel || '目录同步'}
      onClick={() => setOpen(value => !value)}>
      {activeLabel ? <svg className="directory-sync-ring" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6"/><circle cx="8" cy="8" r="6" pathLength="100"
          strokeDasharray={((fraction ?? 0.25) * 100) + ' 100'} transform="rotate(-90 8 8)"/>
      </svg> : <Icon name="syncVertical"/>}<span>{activeLabel || '同步'}{activeLabel && percent && ' ' + percent}</span><Icon name="chev"/>
    </button>
    {open && createPortal(<div ref={panel} id={id} role="dialog" aria-label="目录同步" tabIndex={-1} className="directory-sync-panel wb"
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.stopPropagation()
          setOpen(false)
          button.current?.focus()
        }
      }}>
      <div className="directory-sync-content">
        <header><strong>{activeLabel || (editing ? '绑定同步目录' : '目录同步')}</strong><small>{address.host}</small></header>
        {panelBody()}
        {error && <p role="alert">{error}</p>}
      </div>
    </div>, document.body)}
  </>
}
