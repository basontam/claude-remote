import type { UpdaterState } from '../../shared/updater'
import { useEffect, useState } from 'react'

export type UpdaterStatus = 'idle' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error'

export interface AppUpdaterSnapshot {
  status: UpdaterStatus
  currentVersion: string
  version?: string
  releaseNotes?: string
  releaseDate?: string
  progress: number
  error: string
  autoCheck?: UpdaterState['autoCheck']
  justUpdated: boolean
  waitingIdle: boolean
  dismissed: boolean
  confirmOpen: boolean
}

const initialSnapshot: AppUpdaterSnapshot = {
  status: 'idle',
  currentVersion: '',
  progress: 0,
  error: '',
  justUpdated: false,
  waitingIdle: false,
  dismissed: false,
  confirmOpen: false,
}

let current: AppUpdaterSnapshot = initialSnapshot
let initialized = false
let retryTimer: ReturnType<typeof setTimeout> | undefined
let justUpdatedTimer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<() => void>()

function emit() {
  for (const fn of listeners) fn()
}

function setState(patch: Partial<AppUpdaterSnapshot>) {
  current = { ...current, ...patch }
  emit()
}

function applyRemoteState(remote: Partial<AppUpdaterSnapshot> & { status?: UpdaterStatus }) {
  const versionChanged = !!remote.version && remote.version !== current.version
  const status = remote.status ?? current.status
  setState({
    status,
    autoCheck: remote.autoCheck ?? current.autoCheck,
    currentVersion: remote.currentVersion ?? current.currentVersion,
    version: remote.version,
    releaseNotes: remote.releaseNotes,
    releaseDate: remote.releaseDate,
    progress: remote.progress ?? (status === 'downloaded' ? 100 : status === 'downloading' ? current.progress : 0),
    error: remote.error ?? (status === 'error' ? current.error : ''),
    justUpdated: remote.justUpdated ?? current.justUpdated,
    waitingIdle: status === 'downloaded' ? current.waitingIdle : false,
    dismissed: versionChanged || status === 'downloading' || status === 'installing' ? false : current.dismissed,
    confirmOpen: status === 'downloading' || status === 'installing' || status === 'idle' ? false : current.confirmOpen,
  })
  if (remote.justUpdated) {
    clearTimeout(justUpdatedTimer)
    justUpdatedTimer = setTimeout(() => {
      void dismissJustUpdated()
    }, 6000)
  }
}

function ensureSubscribed() {
  if (initialized) return
  const api = window.ttmux?.updater
  if (!api) return
  initialized = true

  if (typeof api.onState === 'function') {
    api.onState(state => applyRemoteState(state))
  } else {
    api.onAvailable(info =>
      applyRemoteState({
        status: 'available',
        version: info.version,
        releaseNotes: info.releaseNotes,
        releaseDate: info.releaseDate,
      }),
    )
    api.onProgress(data => setState({ status: 'downloading', progress: data.percent }))
    api.onDownloaded(data => setState({ status: 'downloaded', version: data.version, progress: 100 }))
    api.onError(data => setState({ status: 'error', error: data.message }))
  }

  if (typeof api.state === 'function') {
    void api.state().then(state => {
      if (state) applyRemoteState(state)
    }).catch(() => {})
  }
}

export async function installUpdateNow(force = false) {
  const api = window.ttmux?.updater
  if (!api) return
  clearTimeout(retryTimer)
  try {
    const receipt = await api.install(force)
    if (receipt === 'busy') {
      setState({ status: 'downloaded', waitingIdle: true, error: '' })
      retryTimer = setTimeout(() => {
        void installUpdateNow(false)
      }, 5000)
    } else if (receipt === 'installing') {
      setState({ status: 'installing', waitingIdle: false, error: '' })
    } else {
      throw Error('未收到安装程序启动回执')
    }
  } catch (e) {
    setState({ status: 'error', waitingIdle: false, error: e instanceof Error ? e.message : String(e) })
  }
}

export async function startOneClickUpdate() {
  const api = window.ttmux?.updater
  if (!api) return
  if (current.status === 'downloading' || current.status === 'installing') return
  if (current.status === 'downloaded') {
    await installUpdateNow(false)
    return
  }
  setState({ status: 'downloading', progress: 0, error: '', dismissed: false, waitingIdle: false })
  try {
    const downloaded = await api.download()
    if (!downloaded?.success) throw Error(downloaded?.error || '未收到安装包下载回执')
    await installUpdateNow(false)
  } catch (e) {
    setState({ status: 'error', error: e instanceof Error ? e.message : String(e) })
  }
}

export function openUpdateConfirm() {
  if (current.status === 'downloading' || current.status === 'installing') return
  if (current.status === 'downloaded') {
    void installUpdateNow(true)
    return
  }
  if (current.version) {
    setState({ confirmOpen: true, dismissed: false })
  }
}

export function closeUpdateConfirm() {
  if (current.confirmOpen) setState({ confirmOpen: false })
}

export async function confirmAndStartUpdate() {
  setState({ confirmOpen: false })
  await startOneClickUpdate()
}

export function dismissUpdatePrompt() {
  setState({ dismissed: true, confirmOpen: false })
}

export async function dismissJustUpdated() {
  clearTimeout(justUpdatedTimer)
  if (current.justUpdated) setState({ justUpdated: false })
  try {
    await window.ttmux?.updater?.dismissUpdated?.()
  } catch {}
}

export function useAppUpdater() {
  const [snap, setSnap] = useState<AppUpdaterSnapshot>(() => current)
  useEffect(() => {
    ensureSubscribed()
    const sync = () => setSnap(current)
    listeners.add(sync)
    sync()
    return () => {
      listeners.delete(sync)
    }
  }, [])
  return {
    ...snap,
    requestUpdate: openUpdateConfirm,
    closeConfirm: closeUpdateConfirm,
    confirmUpdate: confirmAndStartUpdate,
    startUpdate: startOneClickUpdate,
    installNow: installUpdateNow,
    dismiss: dismissUpdatePrompt,
    dismissJustUpdated,
  }
}
