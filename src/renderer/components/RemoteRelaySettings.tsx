import React, { useCallback, useEffect, useState } from 'react'
import type { RemoteRelayStatus } from '../../shared/remoteRelay'

export default function RemoteRelaySettings({ host, onChanged }: { host: string; onChanged?: () => void }) {
  const [view, setView] = useState<RemoteRelayStatus>()
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')

  const refresh = useCallback(async (targetHost: string) => {
    if (!targetHost) return
    setBusy(true)
    setStatus('正在检测远端用量中继状态…')
    try {
      const result = await window.ttmux.relay.status(targetHost)
      setView(result)
      setStatus(result.reason || (result.installed
        ? (result.outdated ? '已启用（发现新版中继脚本，可一键更新）' : '已启用 · 新开或重连 Claude 会话将实时回传 5h/7d 额度与上下文')
        : '未开启 · 开启后将自动在远端配置中继，告别 30 分钟快照延迟'))
    } catch {
      setView(undefined)
      setStatus('检测失败，请确认 SSH 连接后重试')
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    if (!host) {
      setView(undefined)
      setStatus('')
      return
    }
    let active = true
    setBusy(true)
    setStatus('正在检测远端用量中继状态…')
    window.ttmux.relay.status(host).then(result => {
      if (!active) return
      setView(result)
      setStatus(result.reason || (result.installed
        ? (result.outdated ? '已启用（发现新版中继脚本，可一键更新）' : '已启用 · 实时回传 5h/7d 额度、上下文与工具状态')
        : '未开启 · 开启后自动在远端部署，实时同步 5h/7d 额度'))
    }).catch(() => {
      if (!active) return
      setView(undefined)
      setStatus('检测失败，请确认 SSH 连接后重试')
    }).finally(() => {
      if (active) setBusy(false)
    })
    return () => { active = false }
  }, [host])

  const apply = async (enabled: boolean) => {
    if (!host || busy) return
    setBusy(true)
    setStatus(enabled ? '正在通过 SSH 部署远端中继并配置 tmux 透传…' : '正在从远端卸载用量中继并恢复原状态栏…')
    try {
      const result = await window.ttmux.relay.set(host, enabled)
      setView(result)
      if (result.supported && result.installed === enabled) {
        setStatus(enabled
          ? '已开启远端实时用量中继（新开或重连 Claude 会话立即生效）'
          : '已关闭远端用量中继并恢复原有状态栏')
        onChanged?.()
      } else {
        setStatus(result.reason || (enabled ? '开启未生效，请重试或使用手动命令' : '关闭未生效，请重试'))
      }
    } catch {
      setStatus(enabled ? '远端部署失败，请检查 SSH 连接后重试' : '远端卸载失败，请检查 SSH 连接后重试')
    } finally {
      setBusy(false)
    }
  }

  const copyFallback = async () => {
    try {
      const cmd = await window.ttmux.relay.installCommand()
      await navigator.clipboard.writeText(cmd)
      setCopyState('copied')
      setTimeout(() => setCopyState('idle'), 2000)
    } catch {
      setCopyState('failed')
      setTimeout(() => setCopyState('idle'), 2000)
    }
  }

  const installed = !!view?.installed
  const canToggle = !!host && !busy && (!view || view.supported)
  const modeLabel = view?.mode === 'container' ? '托管容器' : view?.mode === 'host' ? '宿主机' : ''

  return <section aria-label="远端实时用量中继">
    <h3>远端实时用量中继</h3>
    <div className="settings-group">
      <div className="settings-line">
        <div>
          自动开启用量中继
          <small>{host ? `${host} · 通过官方 statusLine 与 Hooks 零延迟回传 5h/7d 额度与上下文` : '请先在左侧选择远端 SSH 主机'}</small>
        </div>
        <button
          type="button"
          className="settings-switch"
          role="switch"
          aria-label="自动开启远端实时用量中继"
          aria-checked={installed}
          disabled={!canToggle}
          onClick={() => void apply(!installed)}
        />
      </div>
      <div className="settings-line flex-wrap py-2">
        <div className="min-w-0 flex-1 break-words">
          {view?.scope && <small>{modeLabel ? `${modeLabel} · ` : ''}{view.scope}</small>}
          {view?.tmuxNote && <small>{view.tmuxNote}</small>}
          {!view?.tmuxNote && view?.passthrough === 'on' && <small>tmux allow-passthrough 已开启</small>}
          {!view?.tmuxNote && view?.passthrough === 'off' && <small>tmux allow-passthrough 当前关闭，开启开关时将尝试自动启用</small>}
        </div>
        <div className="settings-control flex flex-wrap gap-2">
          {view?.installed && view.outdated && (
            <button type="button" disabled={!host || busy} onClick={() => void apply(true)}>更新脚本</button>
          )}
          <button type="button" disabled={!host || busy} onClick={() => void refresh(host)}>重新检测</button>
          <button type="button" onClick={() => void copyFallback()}>
            {copyState === 'copied' ? '已复制命令' : copyState === 'failed' ? '复制失败' : '复制手动命令'}
          </button>
        </div>
      </div>
    </div>
    <p role="status">{status}</p>
    <p className="text-xs text-text-muted">
      开关自动在远端写入 <code>~/.ttmux/ttmux-relay.py</code> 并配置 Claude 官方 <code>statusLine</code> 与 Hooks，关闭时一键还原原有状态栏。如当前未安装中继，底栏也会自动镜像终端已显示的 5h 额度。
    </p>
  </section>
}
