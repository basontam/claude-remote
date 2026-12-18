import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { queueIdleFromRead, queueIdleLifetime, queueInputMatches, terminalPhase, usableQueueIdle, type LocalTerminalInput, type QueueIdleReceipt, type ScreenMode, type SessionFooter } from '../utils/sessionFooter'
import {
  composerContext, composerEffort, composerEffortDisplay, composerModel, effortLabels,
  knownPermissionMode, latestPermissionMode, modelName, modelOptionIndex, modeLabels,
  samePermissionMode,
  type ControlField, type ControlQuota, type ControlRequest, type ControlReply,
  type ControlTarget, type ControlView, type ControlUsage, type ModelTypes,
  type NativeMenu, type ObservedPermissionMode,
} from '../../shared/sessionControls'
import { ControlOutbox, type ControlIntent, type IntentField } from '../../shared/controlIntents'

type Catalogs = Partial<Record<ControlField, string[]>>
type List = {
  field: ControlField
  scope: string
  model: string
  choices: string[]
  modelTypes?: ModelTypes
  openedAt: number
  source: 'exact' | 'lkg'
  notice?: string
}
type ModelChoice = { scope: string; model: string; label: string }
type NativeEffort = { effort: string; at: number; generation: string; model: string }
type State = {
  key: string
  read?: boolean
  readError?: string
  readAt?: number
  effortSince?: number
  nativeEffort?: NativeEffort
  idle?: QueueIdleReceipt
  view?: ControlView
  mode?: ObservedPermissionMode
  availableModes?: string[]
  menu?: NativeMenu
  menuScope?: string
  field?: ControlField
  list?: List
  lkgList?: List
  modelChoice?: ModelChoice
  pending?: boolean
  hint?: string
  lookupError?: { field: ControlField; reason: string }
  previousMode?: string
}
type Relay = {
  key: string
  usage: ControlUsage
  quotas?: ControlQuota
  phase: ControlView['phase']
  phaseAt: number
  modeAt: number
  mode?: string
}

export function useSessionControls(
  target: ControlTarget | undefined,
  paneId: number,
  visible: boolean,
  field: ControlField | undefined,
  showTerminal: () => void,
  screenMode?: ScreenMode,
  suspendModeRetry = false,
  queueWaiting = false,
  queueRequestId?: number | string,
  onStaleChoices?: (field: ControlField) => void,
  readLocalInput?: () => LocalTerminalInput | undefined,
  immediate = false,
) {
  const key = target ? [target.id, target.sid, target.identity, target.token].join('|') : ''
  const live = useRef('')
  live.current = visible ? key : ''
  const staleCallback = useRef(onStaleChoices)
  staleCallback.current = onStaleChoices
  const localReader = useRef(readLocalInput)
  localReader.current = readLocalInput

  const controlOutbox = useMemo(() => new ControlOutbox(150), [])
  const intentState = useSyncExternalStore(controlOutbox.subscribe, controlOutbox.get)

  const [state, setState] = useState<State>({ key: '' })
  const [readFlight, setReadFlight] = useState<Promise<ControlReply>>()
  const [relay, setRelay] = useState<Relay>()
  const [screen, setScreen] = useState<{ key: string; at: number; contextAt?: number; footer: SessionFooter }>()
  const [localInput, setLocalInput] = useState<{ key: string; at: number; input: LocalTerminalInput }>()
  const localInputRef = useRef<LocalTerminalInput>()
  const verified = useRef('')
  const reading = useRef<Promise<ControlReply>>()
  const startup = useRef({ initialRead: false, retries: 0, modeObserved: false })
  const lock = useRef<symbol>()
  const openingMenu = useRef<{ token: symbol; closed: boolean }>()
  const seq = useRef(0)
  const idleReceipt = useRef<QueueIdleReceipt>()
  const receiptRequestId = useRef<number | string>()
  const lastObstruction = useRef(0)
  const lastBusyObstruction = useRef(0)
  const lastIdleHint = useRef(0)
  const preloaded = useRef<{
    key: string
    scope: string
    model: string
    catalogs: Catalogs
    modelTypes?: ModelTypes
    expires?: Partial<Record<ControlField, number>>
    lkgCatalogs?: Catalogs
    lkgModelTypes?: ModelTypes
    lkgExpires?: Partial<Record<ControlField, number>>
  }>()
  const bridge = window.ttmuxSessionControls
  const local = visible && state.key === key ? state : undefined
  const sample = relay?.key === key ? relay : undefined
  const native = local?.view
  const nativeAt = local?.readAt ?? 0
  const footer = screen?.key === key && screen.at >= nativeAt ? screen.footer : undefined
  const statusAt = sample?.usage.statusSampledAt === undefined ? sample?.usage.sampledAt : sample?.usage.statusSampledAt
  const sampledModel =
    statusAt && statusAt >= nativeAt && statusAt >= (native?.modelSince ?? 0) && statusAt <= Date.now() + 5000
      ? sample?.usage.model
      : undefined
  const reportedModel =
    (footer?.model && screen!.at >= (statusAt ?? 0) ? footer.model : sampledModel) ||
    composerModel(native, sample?.usage, Date.now()) ||
    footer?.model
  const modelKey = reportedModel || ''
  const effortModel = reportedModel ? modelName(reportedModel) : undefined
  const generation = native?.generation
  const nativeEffort = local?.nativeEffort
  const confirmedEffort =
    nativeEffort && nativeEffort.generation === generation && nativeEffort.model === effortModel
      ? nativeEffort
      : undefined
  useEffect(() => {
    if (nativeEffort && !confirmedEffort) {
      setState(old => (old.nativeEffort === nativeEffort ? { ...old, nativeEffort: undefined } : old))
    }
  }, [nativeEffort, confirmedEffort])

  const modelChanged = !!reportedModel && !!native?.model && modelName(reportedModel) !== modelName(native.model)
  const scope = modelChanged ? '' : native?.catalogScope || ''
  const effortKey = field === 'effort' ? modelKey : ''
  const opened = useRef({ field, at: performance.now(), key, scope, model: effortKey })
  if (opened.current.field !== field || opened.current.key !== key) {
    opened.current = { field, at: performance.now(), key, scope, model: effortKey }
  }
  if (scope && (!opened.current.scope || (opened.current.scope === scope && field === 'effort' && !opened.current.model && effortKey))) {
    opened.current = { ...opened.current, scope, model: effortKey }
  }
  const changedScope = !!field && !!scope && !!opened.current.scope && (opened.current.scope !== scope || opened.current.model !== effortKey)
  const phase = terminalPhase(
    native ? { phase: native.phase, at: nativeAt } : undefined,
    sample ? { phase: sample.phase, at: sample.phaseAt } : undefined,
    footer ? { phase: footer.phase, at: screen!.at } : undefined,
  )
  const reportedMode = latestPermissionMode(
    Date.now(),
    screenMode && screenMode.token === target?.token ? screenMode : undefined,
    sample?.mode ? { mode: sample.mode, at: sample.modeAt } : undefined,
    local?.mode,
  )?.mode

  const intents = intentState.connectionKey === key ? intentState.intents : {}
  const modeIntent = intents.mode
  const modelIntent = intents.model
  const effortIntent = intents.effort
  const hasPendingIntents = controlOutbox.hasPending(key)
  const failedIntents = controlOutbox.failedIntents(key)

  const reportedEffort = composerEffort(
    native,
    reportedModel,
    sample?.usage,
    footer && { ...footer, at: screen!.at },
    Date.now(),
    local?.effortSince,
    confirmedEffort,
  )
  const reportedEffortDisplay = composerEffortDisplay(reportedEffort, native, reportedModel)

  // 三态融合展示：有效乐观意图（debouncing/queued/syncing）优先呈现，失败时回滚至远端实测值。
  const activeIntent = (item: ControlIntent | undefined) =>
    item && item.status !== 'failed' ? item : undefined
  const activeModeIntent = activeIntent(modeIntent)
  const activeModelIntent = activeIntent(modelIntent)
  const activeEffortIntent = activeIntent(effortIntent)

  const mode = activeModeIntent?.value ?? reportedMode
  const model = activeModelIntent ? (activeModelIntent.displayValue || activeModelIntent.value) : reportedModel
  const effort = activeEffortIntent?.value ?? reportedEffort
  const effortDisplay = activeEffortIntent
    ? {
        label: effortLabels[activeEffortIntent.value] || activeEffortIntent.value,
        title: activeEffortIntent.status === 'queued' ? '任务结束后自动应用' : '正在同步到远端会话',
      }
    : reportedEffortDisplay

  const rechecking = !!readFlight && readFlight === reading.current
  const lookupError = local?.lookupError?.field === field ? local?.lookupError?.reason : undefined
  const nativeIdle = !rechecking && verified.current === key && !local?.readError && native?.phase === 'idle' && phase === 'idle'
  const canControl = !!native?.exclusive || native?.canControl === true
  const canSelect = nativeIdle && canControl
  const openMenuField = native?.phase === 'menu' ? native.openMenuField : undefined
  const canAdoptOpenMenu =
    !!field && !rechecking && verified.current === key && !local?.readError &&
    canControl && native?.phase === 'menu' && openMenuField === field
  const nativeCanCycle = nativeIdle && !!native?.canCycle && !!reportedMode && native.mode === reportedMode
  const busy = ['busy', 'approval', 'draft'].includes(phase)
  const readyToLookup = !!local?.read && !local.readError && (!!scope || canSelect || canAdoptOpenMenu)
  const list = local?.list
  const lkgList = local?.lkgList
  const pushed = preloaded.current
  const warmChoices =
    field && !changedScope && scope && pushed?.key === key && pushed.scope === scope &&
    (field !== 'effort' || (!!effortKey && pushed.model === effortKey)) && Date.now() < (pushed.expires?.[field] ?? 0)
      ? pushed.catalogs[field]
      : undefined
  const warmLkgChoices =
    field && !changedScope && pushed?.key === key &&
    (field !== 'effort' || (!!effortKey && pushed.model === effortKey)) && Date.now() < (pushed.lkgExpires?.[field] ?? 0)
      ? pushed.lkgCatalogs?.[field]
      : undefined

  const exactCached: List | undefined =
    field && scope && !changedScope && !local?.menu
      ? list?.source === 'exact' && list.field === field && list.scope === scope && list.model === effortKey &&
        (list.openedAt === opened.current.at || !!list.notice)
        ? list
        : warmChoices?.length
          ? {
              field,
              scope,
              model: effortKey,
              choices: warmChoices,
              modelTypes: field === 'model' ? pushed?.modelTypes : undefined,
              openedAt: opened.current.at,
              source: 'exact',
              notice: undefined,
            }
          : undefined
      : undefined

  const lkgCached: List | undefined =
    !exactCached && field && !changedScope && !local?.menu
      ? lkgList?.field === field && lkgList.model === effortKey && lkgList.openedAt === opened.current.at
        ? lkgList
        : warmLkgChoices?.length
          ? {
              field,
              scope: '',
              model: effortKey,
              choices: warmLkgChoices,
              modelTypes: field === 'model' ? pushed?.lkgModelTypes : undefined,
              openedAt: opened.current.at,
              source: 'lkg',
            }
          : undefined
      : undefined

  const cached = exactCached ?? lkgCached
  const inputBlocked = !native?.generation || !!local?.pending || !!local?.menu || (hasPendingIntents && !(immediate && phase === 'busy'))
  const blocked = phase !== 'idle' || inputBlocked
  const current = useRef({
    scope,
    effortKey,
    field,
    phase,
    blocked,
    inputBlocked,
    queueWaiting,
    queueRequestId,
    generation,
    effortModel,
    reportedMode,
    reportedModel: modelKey,
    canSelect,
    nativeCanCycle,
  })
  current.current = {
    scope,
    effortKey,
    field,
    phase,
    blocked,
    inputBlocked,
    queueWaiting,
    queueRequestId,
    generation,
    effortModel,
    reportedMode,
    reportedModel: modelKey,
    canSelect,
    nativeCanCycle,
  }
  function receiptObstruction(receipt: QueueIdleReceipt | undefined) {
    return receipt?.nativeInput === 'busy'
      ? Math.max(lastBusyObstruction.current, lastIdleHint.current)
      : lastObstruction.current
  }
  const freshIdle =
    !document.hidden && !inputBlocked && queueInputMatches(local?.idle, phase, true) &&
    usableQueueIdle(local?.idle, receiptObstruction(local?.idle), Date.now()) &&
    idleReceipt.current === local.idle && receiptRequestId.current === queueRequestId
      ? local.idle
      : undefined
  // 共享会话也要唤醒队头 effect，是否自动写入由领取时的参数决定。
  const queueDrain = queueWaiting ? freshIdle : undefined
  const queueDrainReason = queueWaiting && freshIdle && !freshIdle.exclusive ? '其他客户端也在使用此会话，请手动发送' : undefined
  const [, updateQueueSignal] = useState(0)

  function applyReadSnapshot(
    result: ControlReply,
    at: number,
    requestId: number | string | undefined,
    manual = false,
  ) {
    const view = result.reason ? undefined : result.view
    const candidate =
      requestId === current.current.queueRequestId
        ? queueIdleFromRead(view, target!.token, at, Date.now())
        : undefined
    const receipt = candidate && at > receiptObstruction(candidate) ? candidate : undefined
    idleReceipt.current = receipt
    receiptRequestId.current = requestId
    verified.current = view ? key : ''
    if (view?.catalogScope && (result.catalogs || result.lkgCatalogs)) {
      preloaded.current = {
        key,
        scope: view.catalogScope,
        model: view.model || '',
        expires: result.catalogExpires,
        catalogs: result.catalogs || {},
        modelTypes: result.modelTypes,
        lkgCatalogs: result.lkgCatalogs,
        lkgModelTypes: result.lkgModelTypes,
        lkgExpires: result.lkgCatalogExpires,
      }
    } else if (!view?.catalogScope) {
      preloaded.current = undefined
    }
    setState(old => {
      if (!view) {
        return {
          ...old,
          key,
          read: true,
          readError: result.reason || '暂未读到当前终端状态',
          idle: undefined,
          list: undefined,
          view: old.view ? { ...old.view, phase: 'unknown', canCycle: false, catalogScope: undefined } : undefined,
        }
      }
      const changed = !!old.previousMode && !!view?.mode && old.previousMode !== view.mode
      const next =
        view?.phase === 'menu' && old.view?.generation === view.generation
          ? {
              ...old.view,
              ...view,
              model: view.model ?? old.view?.model,
              effort: view.effort ?? old.view?.effort,
              effortConfig: view.effortConfig ?? old.view?.effortConfig,
              usage: view.usage ?? old.view?.usage,
              catalogScope: view.catalogScope ?? old.view?.catalogScope,
            }
          : view
      const keptList =
        old.view?.generation === view.generation && old.list && old.list.scope === view?.catalogScope &&
        (old.list.field === 'model' || old.list.model === view.model)
          ? old.list
          : undefined
      const previous =
        old.view?.generation && view.generation && old.view.generation !== view.generation ? undefined : old.mode
      const nextMode = latestPermissionMode(
        Date.now(),
        previous,
        view.mode ? { mode: view.mode, at: view.modeSampledAt ?? at } : undefined,
      )
      const availableModes = result.availableModes?.length
        ? result.availableModes
        : old.view?.generation && view.generation && old.view.generation !== view.generation
          ? undefined
          : old.availableModes
      return {
        ...old,
        key,
        read: true,
        readAt: at,
        readError: view.phase === 'unknown' ? '暂未确认终端模式状态' : undefined,
        ...(manual ? { lookupError: undefined } : {}),
        idle: receipt,
        view: next,
        mode: nextMode,
        availableModes,
        list: manual ? undefined : keptList,
        ...(changed ? { hint: '已读取远端新模式', previousMode: undefined } : {}),
      }
    })
  }

  // after 取入队和上次发送完成时间的较新值。每次发送只领取一张回执。
  function takeQueueDrain(after: number, automatic = true, allowBusy = false) {
    const receipt = idleReceipt.current
    if (
      (automatic && (!current.current.queueWaiting || !receipt?.exclusive)) ||
      live.current !== key ||
      document.hidden ||
      lock.current ||
      reading.current ||
      current.current.inputBlocked ||
      receiptRequestId.current !== current.current.queueRequestId ||
      !queueInputMatches(receipt, current.current.phase, allowBusy) ||
      !usableQueueIdle(receipt, Math.max(after, receiptObstruction(receipt)), Date.now())
    ) {
      return
    }
    idleReceipt.current = undefined
    updateQueueSignal(n => n + 1)
    return receipt
  }

  async function refresh(cancel?: AbortSignal, manual = false) {
    if (!target || !bridge || lock.current || reading.current || live.current !== key || cancel?.aborted) return
    const request = ++seq.current
    const at = Date.now()
    const requestId = current.current.queueRequestId
    const flight: Promise<ControlReply> = bridge(target, { op: 'read' }).catch(() => ({}))
    reading.current = flight
    setReadFlight(flight)
    const result = await flight
    if (reading.current === flight) {
      reading.current = undefined
      setReadFlight(undefined)
    }
    if (request !== seq.current || cancel?.aborted) return
    if (live.current !== key) return
    applyReadSnapshot(result, at, requestId, manual)
  }

  function scheduleRead(delay: number) {
    const cancel = new AbortController()
    const timer = setTimeout(async () => {
      // 当前读取可能早于 Stop 或入队，结束后再执行本次触发的读取。
      await reading.current
      if (!document.hidden) void refresh(cancel.signal)
    }, delay)
    return () => {
      clearTimeout(timer)
      cancel.abort()
    }
  }

  useEffect(() => {
    lock.current = undefined
    reading.current = undefined
    setReadFlight(undefined)
    startup.current = { initialRead: false, retries: 0, modeObserved: false }
    verified.current = ''
    idleReceipt.current = undefined
    lastObstruction.current = 0
    lastBusyObstruction.current = 0
    lastIdleHint.current = 0
    preloaded.current = undefined
    controlOutbox.reset(key)
    setState({ key })
    setRelay(undefined)
    setScreen(undefined)
    setLocalInput(undefined)
    localInputRef.current = undefined
    if (!target) return
    let received = false
    let disposed = false
    function obstruct(at: number, busyOnly = false) {
      lastObstruction.current = Math.max(lastObstruction.current, at)
      if (!busyOnly) lastBusyObstruction.current = Math.max(lastBusyObstruction.current, at)
      if (idleReceipt.current && at >= idleReceipt.current.requestedAt && (!busyOnly || idleReceipt.current.nativeInput !== 'busy')) {
        idleReceipt.current = undefined
      }
    }
    function observeIdle(at: number) {
      lastIdleHint.current = Math.max(lastIdleHint.current, at)
      if (idleReceipt.current?.nativeInput === 'busy' && at >= idleReceipt.current.requestedAt) idleReceipt.current = undefined
    }
    function accept(s: any) {
      const r = s?.remoteControl
      if (s?.source === 'remote' && s.sessionId === target!.sid && r?.connection === target!.token) {
        // 钳制远端时间戳不超过本机时钟，避免跨机时钟偏快导致 lastObstruction 长期屏蔽空闲回执。
        const now = Date.now()
        const eventAt = r.phaseAt ? Math.min(r.phaseAt, now) : 0
        if (r.phase === 'busy') obstruct(eventAt, true)
        else if (r.phase === 'approval' || r.phase === 'draft' || r.phase === 'menu') obstruct(eventAt, false)
        if (r.phase === 'idle') observeIdle(eventAt)
        setRelay(old =>
          old?.key === key && old.usage.sampledAt === r.usage.sampledAt && old.usage.statusSampledAt === r.usage.statusSampledAt &&
          old.usage.model === r.usage.model && old.usage.effort === r.usage.effort &&
          old.modeAt === r.modeAt && old.mode === r.mode && old.phaseAt === (r.phaseAt ?? 0) &&
          old.quotas?.sampledAt === r.quotas?.sampledAt
            ? old
            : { key, usage: r.usage, quotas: r.quotas, mode: r.mode, modeAt: r.modeAt, phase: r.phase, phaseAt: r.phaseAt ?? 0 },
        )
      } else {
        setRelay(undefined)
      }
    }
    const unsubscribe = window.ttmux.claude.onUpdate(states => {
      received = true
      accept(states[paneId])
    })
    void window.ttmux.claude
      .state(paneId)
      .then(s => {
        if (!disposed && !received) accept(s)
      })
      .catch(() => {})
    const observe = (event: Event) => {
      const item = (event as CustomEvent<{ paneId: number; token: string; footer?: SessionFooter; input?: LocalTerminalInput; at: number }>).detail
      if (item?.paneId === paneId && item.token === target.token) {
        if (item.input) {
          localInputRef.current = item.input
          setLocalInput({ key, at: item.at, input: item.input })
          if (!item.footer && (item.input.phase === 'approval' || item.input.phase === 'menu')) {
            obstruct(item.at, false)
          }
        }
        if (item.footer) {
          if (item.footer.phase === 'busy') obstruct(item.at, true)
          else if (item.footer.phase !== 'idle') obstruct(item.at, false)
          else observeIdle(item.at)
          setScreen(old =>
            old?.key === key && old.at > item.at
              ? old
              : {
                  key,
                  at: item.at,
                  footer: item.footer!,
                  contextAt:
                    item.footer!.percent == null
                      ? undefined
                      : old?.key === key && old.footer.percent === item.footer!.percent
                        ? old.contextAt
                        : item.at,
                },
          )
        }
      }
    }
    window.addEventListener('ttmux:session-footer', observe)
    return () => {
      disposed = true
      unsubscribe()
      window.removeEventListener('ttmux:session-footer', observe)
      seq.current++
    }
  }, [key, paneId, controlOutbox])

  // 防抖到期自动提升为 queued，触发后台排空
  useEffect(() => {
    const delay = controlOutbox.nextDebounceDelay(key)
    if (delay === undefined) return
    const timer = setTimeout(() => {
      controlOutbox.promoteReady(key)
    }, delay)
    return () => clearTimeout(timer)
  }, [key, intentState, controlOutbox])

  useEffect(() => {
    if (!visible) {
      idleReceipt.current = undefined
      startup.current.initialRead = false
      return
    }
    if (!target || !bridge || startup.current.initialRead) return
    startup.current.initialRead = true
    return scheduleRead(0)
  }, [key, visible, paneId])

  const idleHintAt = Math.max(sample?.phase === 'idle' ? sample.phaseAt : 0, screen?.footer.phase === 'idle' ? screen.at : 0)
  const screenBusy = screen?.footer.phase === 'busy'
  useEffect(() => {
    const hintAt = Math.max(idleHintAt, screenBusy && current.current.queueWaiting ? screen!.at : 0)
    if (
      hintAt <= nativeAt ||
      (!current.current.blocked && !current.current.queueWaiting && !hasPendingIntents) ||
      !key || !visible || !bridge || local?.pending || local?.menu || document.hidden
    ) {
      return
    }
    // Stop 有可能早于终端重画。空闲提示或首次进入原生忙碌界面时只补读一次。
    return scheduleRead(250)
  }, [key, paneId, visible, idleHintAt, screenBusy, local?.pending, local?.menu, hasPendingIntents])

  useEffect(() => {
    if (!queueWaiting || !key || !visible || !bridge || local?.pending || local?.menu || document.hidden) return
    // 忙碌时只在 CLI 明示快捷键时直通。否则由远端先确认粘贴后的草稿，再按实际提示插话。
    // 若本地状态不明确或外层门槛未消费，180ms 内自动落回正常远端 op:read 核验。
    let fallbackCancel: (() => void) | undefined
    const directTimer = setTimeout(() => {
      if (document.hidden || live.current !== key || !current.current.queueWaiting) return
      const now = Date.now()
      const snap = localReader.current?.() ?? localInputRef.current
      if (snap) {
        localInputRef.current = snap
        setLocalInput({ key, at: now, input: snap })
      }
      const localPhase =
        snap?.nativeInput === 'idle' || snap?.nativeInput === 'busy'
          ? snap.nativeInput
          : !snap && native?.phase === 'idle' && now - nativeAt < 12000
            ? 'idle'
            : undefined
      if (
        queueRequestId !== undefined &&
        !lock.current &&
        !reading.current &&
        verified.current === key &&
        native?.generation &&
        native.exclusive &&
        !inputBlocked &&
        localPhase &&
        (localPhase === 'idle' || !!snap?.sendNowHint) &&
        localPhase === current.current.phase
      ) {
        const candidate: QueueIdleReceipt = {
          connection: target!.token,
          generation: native.generation,
          exclusive: true,
          requestedAt: now,
          sampledAt: now,
          expiresAt: now + queueIdleLifetime,
          nativeInput: localPhase,
          localDirect: true,
          ...(localPhase === 'busy'
            ? { sendNow: true, sendNowHint: snap?.sendNowHint }
            : {}),
        }
        if (now > receiptObstruction(candidate)) {
          idleReceipt.current = candidate
          receiptRequestId.current = queueRequestId
          setState(old => (old.key === key ? { ...old, idle: candidate } : old))
          fallbackCancel = scheduleRead(180)
          return
        }
      }
      fallbackCancel = scheduleRead(0)
    }, 4)
    // 排队期间每 1.5s 检查是否有仍有效的回执；已过期或失效时主动补读。
    const poll = setInterval(() => {
      if (document.hidden || !current.current.queueWaiting || lock.current || reading.current) return
      const active = idleReceipt.current
      if (
        active &&
        receiptRequestId.current === current.current.queueRequestId &&
        usableQueueIdle(active, receiptObstruction(active), Date.now())
      ) {
        return
      }
      idleReceipt.current = undefined
      void refresh()
    }, 1500)
    return () => {
      clearTimeout(directTimer)
      fallbackCancel?.()
      clearInterval(poll)
    }
  }, [key, paneId, visible, queueWaiting, queueRequestId, local?.pending, local?.menu])

  useEffect(() => {
    const hide = () => {
      if (!document.hidden) return
      const now = Date.now()
      idleReceipt.current = undefined
      lastObstruction.current = now
      lastBusyObstruction.current = now
      updateQueueSignal(n => n + 1)
    }
    document.addEventListener('visibilitychange', hide)
    return () => document.removeEventListener('visibilitychange', hide)
  }, [key])

  useEffect(() => {
    if (!freshIdle) return
    const timer = setTimeout(() => updateQueueSignal(n => n + 1), Math.max(0, freshIdle.expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [freshIdle])

  // 弹窗关闭或切换字段时清理已过期的拉取错误，确保重新点击模型/强度时可重新尝试 op:open。
  useEffect(() => {
    setState(old => (old.lookupError && old.lookupError.field !== field ? { ...old, lookupError: undefined } : old))
  }, [key, field])

  const waitingForOptions = !!field && (!!local?.readError || (!scope && !canSelect))
  const coldBooting = !local?.view || local.view.phase === 'unknown'
  const maxStartupRetries = coldBooting ? 5 : 1
  const coldBootGrace =
    coldBooting &&
    startup.current.retries < maxStartupRetries &&
    local?.readError === '未核实当前前台 Claude 的会话标识'
  const effectiveReadError = coldBootGrace ? undefined : local?.readError || (!bridge ? '当前客户端无法读取会话控件' : undefined)
  const retryAllowed = !!bridge && !!local?.read && !readFlight && (!suspendModeRetry || waitingForOptions) && !local?.pending && !local?.menu && phase !== 'menu'
  useEffect(() => {
    const attempt = startup.current
    if (reportedMode) attempt.modeObserved = true
    if (!retryAllowed || (attempt.modeObserved && !waitingForOptions) || attempt.retries >= maxStartupRetries) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = () => clearTimeout(timer)
    const delay = [350, 700, 1200, 2000, 3000][attempt.retries] ?? 3000
    const schedule = () => {
      stop()
      if (document.hidden || attempt.retries >= maxStartupRetries) return
      timer = setTimeout(() => {
        if (document.hidden || live.current !== key || lock.current || reading.current) return
        attempt.retries += 1
        void refresh()
      }, delay)
    }
    // 新建直连或冷接回首次读取常早于 Claude 首屏绘制完毕；unknown 态下快速阶梯补读（0.35s/0.7s/1.2s/2s/3s）。
    schedule()
    document.addEventListener('visibilitychange', schedule)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', schedule)
    }
  }, [key, retryAllowed, reportedMode, waitingForOptions, coldBooting, maxStartupRetries])

  // 某些版本切换后才异步写入强度。仅在本次切换缺读数时补读，不打开原生菜单。
  const effortRetry = useRef({ id: '', count: 0 })
  const missingEffort = nativeIdle && retryAllowed && !field && !hasPendingIntents &&
    !!local?.effortSince && !!reportedModel && reportedEffortDisplay.label === '待确认'
  useEffect(() => {
    if (!missingEffort) return
    const id = JSON.stringify([key, generation, effortModel, local?.effortSince])
    if (effortRetry.current.id !== id) effortRetry.current = { id, count: 0 }
    const attempt = effortRetry.current
    const delay = [400, 1200, 3000][attempt.count]
    if (delay === undefined) return
    const timer = setTimeout(() => {
      if (document.hidden || live.current !== key || lock.current || reading.current) return
      attempt.count++
      void refresh()
    }, delay)
    return () => clearTimeout(timer)
  }, [key, generation, effortModel, local?.effortSince, missingEffort, local?.readAt])

  const percent = screen?.footer.percent
  const screenAt = screen?.contextAt
  const contextGeneration = state.key === key ? state.view?.generation : undefined
  useEffect(() => {
    if (target && bridge && contextGeneration && screen?.key === key && screenAt && percent != null) {
      void bridge(target, { op: 'screen-context', generation: contextGeneration, percent, sampledAt: screenAt }).catch(() => {})
    }
  }, [key, contextGeneration, percent, screenAt])

  function fallback(reason: string, previousMode?: string) {
    if (live.current !== key) return
    setState(old => ({ ...old, key, menu: undefined, list: undefined, pending: false, hint: reason, previousMode }))
    showTerminal()
  }

  async function act(
    request: Exclude<ControlRequest, { op: 'read' | 'catalog' | 'btw' | 'screen-context' }>,
    options?: { intentId?: number; softError?: boolean; label?: string },
  ) {
    if (!target || !key || live.current !== key || lock.current) {
      if (options?.intentId != null) {
        controlOutbox.fail(
          options.intentId,
          lock.current ? '远端正在处理其他操作，请重试' : '会话状态已切换，请重试',
        )
      }
      return false
    }
    if (!bridge) {
      if (options?.softError && options.intentId != null) {
        controlOutbox.fail(options.intentId, '当前客户端无法执行会话控制')
      } else {
        fallback('请在终端模式中选择仅此会话')
      }
      return false
    }
    const token = Symbol()
    lock.current = token
    if (request.op === 'open') openingMenu.current = { token, closed: false }
    idleReceipt.current = undefined
    reading.current = undefined
    setReadFlight(undefined)
    seq.current++
    const actionField = 'field' in request ? request.field : undefined
    const soft = options?.softError === true
    setState(old => ({
      ...old,
      key,
      field: actionField ?? old.field,
      pending: true,
      lookupError: undefined,
      hint: request.op === 'open' ? '正在读取原生选项…' : soft ? '' : '等待远端确认…',
    }))
    let inlineSnapshotApplied = false
    let cancelledOrphanMenu = false
    try {
      const result = await bridge(target, request)
      if (lock.current !== token) {
        if (options?.intentId != null) controlOutbox.complete(options.intentId)
        return false
      }
      const outboxSnap = controlOutbox.get()
      const activeFieldIntent =
        request.op === 'open' && outboxSnap.connectionKey === key
          ? outboxSnap.intents[request.field]
          : undefined
      const hasActiveFieldIntent = !!activeFieldIntent && activeFieldIntent.status !== 'failed'
      const orphanOpenedMenu =
        request.op === 'open' &&
        ((openingMenu.current?.token === token && openingMenu.current.closed) ||
          (current.current.field !== request.field && !hasActiveFieldIntent))
      if (orphanOpenedMenu) {
        if (result.menu) {
          cancelledOrphanMenu = true
          const closed = await bridge(target, { op: 'cancel', field: request.field, revision: result.menu.revision })
          if (lock.current !== token) return false
          if (closed.reason && live.current === key) {
            setState(old => ({ ...old, pending: false, hint: closed.reason, menu: undefined }))
            return false
          }
        }
        if (live.current === key) setState(old => ({ ...old, pending: false, hint: '', menu: undefined }))
        return false
      }
      if (live.current !== key) {
        verified.current = ''
        if (options?.intentId != null) {
          if (result.reason) {
            controlOutbox.fail(options.intentId, result.reason, result.landedOnHighRisk === true)
          } else {
            controlOutbox.complete(options.intentId)
          }
        }
        setState(old => ({ ...old, pending: false, menu: undefined, list: undefined }))
        return false
      }
      if (request.op === 'select' && result.choices) {
        if (options?.intentId != null) controlOutbox.complete(options.intentId)
        const targetModelKey = request.field === 'effort' ? current.current.reportedModel : ''
        if (current.current.scope !== request.scope || (request.field === 'effort' && effortKey && effortKey !== targetModelKey)) {
          setState(old => ({ ...old, key, pending: false, list: undefined, hint: '会话范围已变化，请重新打开菜单' }))
          return false
        }
        const notice = result.reason || '远端选项已更新，请重新选择'
        if (preloaded.current && preloaded.current.key === key && preloaded.current.scope === request.scope) {
          preloaded.current = {
            ...preloaded.current,
            catalogs: { ...preloaded.current.catalogs, [request.field]: result.choices },
            ...(request.field === 'model' ? { modelTypes: result.modelTypes } : {}),
          }
        }
        const updated: List = {
          field: request.field,
          scope: request.scope,
          model: targetModelKey,
          choices: result.choices,
          modelTypes: result.modelTypes,
          openedAt: opened.current.at,
          source: 'exact',
          notice,
        }
        setState(old => ({ ...old, key, pending: false, menu: undefined, list: updated, hint: '' }))
        staleCallback.current?.(request.field)
        return false
      }
      if (request.op === 'open' && (result.reason || !result.menu)) {
        setState(old => ({
          ...old,
          key,
          pending: false,
          hint: '',
          lookupError: { field: request.field, reason: result.reason || '远端尚未返回可用选项' },
        }))
        return false
      }
      if (
        result.reason ||
        (['apply', 'select', 'cycle', 'set-mode'].includes(request.op) && !result.receipt)
      ) {
        const reason = result.reason || '远端未确认，请重试或在终端模式中核对'
        const at = Date.now()
        setState(old => ({
          ...old,
          key,
          menu: undefined,
          pending: false,
          mode: result.mode && knownPermissionMode(result.mode) ? { mode: result.mode, at } : old.mode,
          availableModes: result.availableModes?.length ? result.availableModes : old.availableModes,
          hint: soft ? '' : reason,
        }))
        if (options?.intentId != null) {
          controlOutbox.fail(options.intentId, reason, result.landedOnHighRisk === true)
        } else if (!soft) {
          fallback(reason)
        }
        return false
      }

      const verifyModel = actionField === 'model' && !!result.receipt
      if (verifyModel && !result.view) preloaded.current = undefined
      const label =
        options?.label ??
        (request.op === 'select'
          ? request.label
          : request.op === 'apply' && request.index != null
            ? local?.menu?.choices[request.index]
            : undefined)
      const confirmedScope = (request.op === 'apply' ? local?.menuScope : scope) || ''
      const actualType = verifyModel ? result.model : undefined
      const observed =
        actionField === 'model' && result.menu?.checked != null
          ? result.menu.choices[result.menu.checked]
          : undefined
      const at = Date.now()
      // 回执里的强度采集于远端切换之后、IPC 返回之前，不能用本机收到回执的时间截断。
      const switched = actualType && result.view?.model && result.view.generation && result.view.modelSince &&
        modelName(result.view.model) === modelName(actualType) ? result.view : undefined
      const switchAt = switched?.modelSince ?? at
      const switchProof = switched?.effort && switched.effortSampledAt && switched.generation && actualType &&
        Object.hasOwn(effortLabels, switched.effort) && switched.effortSampledAt >= switchAt &&
        switched.effortSampledAt <= at + 5000
        ? { effort: switched.effort, at: switched.effortSampledAt, generation: switched.generation, model: modelName(actualType) }
        : undefined
      const menuEffort = result.menu?.checked != null ? result.menu.choices[result.menu.checked] : undefined
      const observedEffort =
        actionField === 'effort'
          ? request.op === 'open'
            ? menuEffort
            : (request.op === 'apply' || request.op === 'select') && label === result.receipt
              ? result.receipt
              : undefined
          : undefined
      const effortProof =
        observedEffort &&
        Object.hasOwn(effortLabels, observedEffort) &&
        generation &&
        generation === current.current.generation &&
        effortModel &&
        effortModel === current.current.effortModel &&
        (!result.model || modelName(result.model) === effortModel)
          ? { effort: observedEffort, at, generation, model: effortModel }
          : undefined

      if (options?.intentId != null) {
        controlOutbox.complete(options.intentId)
      }

      setState(old => ({
        ...old,
        key,
        menu: result.menu,
        menuScope: result.menu ? result.scope : undefined,
        field: actionField,
        pending: false,
        list: undefined,
        ...(label && verifyModel && actualType
          ? { modelChoice: { scope: confirmedScope, model: modelName(actualType), label } }
          : scope && observed && modelKey
            ? { modelChoice: { scope, model: modelName(modelKey), label: observed } }
            : {}),
        ...(verifyModel ? { nativeEffort: switchProof } : effortProof ? { nativeEffort: effortProof } : {}),
        readAt: at,
        ...((verifyModel || (result.receipt && actionField === 'effort')) ? { effortSince: switchAt } : {}),
        mode: result.receipt && result.mode ? { mode: result.mode, at } : old.mode,
        availableModes: result.availableModes?.length ? result.availableModes : old.availableModes,
        // 切模型时保留旧 nativeContext/usage，避免圆环归零闪烁；若带内联快照将在下方立即更新。
        view: result.view
          ? old.view
          : verifyModel
            ? {
                ...old.view!,
                phase: 'unknown',
                catalogScope: undefined,
                model: actualType,
                modelSince: undefined,
                effort: undefined,
                effortConfig: undefined,
              }
            : request.op === 'open'
              ? { ...old.view!, phase: 'menu' }
              : result.receipt
                ? { ...old.view!, phase: 'unknown', ...(result.mode ? { mode: result.mode } : {}) }
                : old.view,
        hint: result.receipt
          ? request.op === 'detach-peers'
            ? '已断开其他静默连接，恢复当前独占控制'
            : '远端已确认仅此会话 · ' + (result.mode ? modeLabels[result.mode] || result.mode : result.receipt)
          : '',
      }))

      if (result.view && request.op !== 'open') {
        inlineSnapshotApplied = true
        applyReadSnapshot(result, at, current.current.queueRequestId, false)
      }
      return true
    } catch {
      if (lock.current === token && live.current !== key) {
        verified.current = ''
        if (options?.intentId != null) {
          controlOutbox.fail(options.intentId, '未收到远端确认，请重试或在终端模式核对')
        }
        setState(old => ({ ...old, pending: false, menu: undefined, list: undefined }))
      } else if (lock.current === token && request.op === 'open') {
        setState(old => ({
          ...old,
          pending: false,
          hint: '',
          lookupError: { field: request.field, reason: '读取失败，请检查远端连接后重试' },
        }))
      } else if (lock.current === token) {
        if (options?.intentId != null) {
          setState(old => ({ ...old, pending: false, menu: undefined }))
          controlOutbox.fail(options.intentId, '未收到远端确认，请重试或在终端模式核对')
        } else if (soft) {
          setState(old => ({ ...old, pending: false, menu: undefined, hint: '未收到远端确认，请重试' }))
        } else {
          fallback('远端未确认，请在终端模式中核对')
        }
      }
      return false
    } finally {
      if (lock.current === token) {
        const closed = openingMenu.current?.token === token && openingMenu.current.closed
        openingMenu.current = undefined
        lock.current = undefined
        // 内联快照已更新完整状态时，无需再发第二次 refresh() 往返！
        if ((request.op !== 'open' || closed || cancelledOrphanMenu) && !inlineSnapshotApplied) {
          void refresh()
        }
      }
    }
  }

  // 本次弹窗的本地查询明确未命中后，才允许自动打开远端菜单。
  const [catalogMiss, setCatalogMiss] = useState<typeof opened.current>()
  useEffect(() => {
    let closed = false
    if (!field || !target || !visible || !bridge || local?.menu || cached) return
    const opening = opened.current
    const activeField = field
    const connection = target
    const lookup = bridge
    const activeModel = effortKey || modelKey || undefined
    async function loadLocalCatalog() {
      const entry = await lookup(connection, { op: 'catalog', field: activeField, model: activeModel }).catch(
        () => ({ reason: '读取选项目录失败，请重试' } as ControlReply),
      )
      if (closed || live.current !== key || opened.current !== opening) return
      if (entry.choices?.length && entry.scope && entry.scope === scope) {
        const exact: List = {
          field: activeField,
          scope: entry.scope,
          model: effortKey,
          choices: entry.choices,
          modelTypes: entry.modelTypes,
          openedAt: opening.at,
          source: 'exact',
        }
        setState(old => ({ ...old, key, list: exact, lkgList: undefined, hint: '' }))
      } else if (entry.lkgChoices?.length) {
        const fallbackList: List = {
          field: activeField,
          scope: '',
          model: effortKey,
          choices: entry.lkgChoices,
          modelTypes: entry.lkgModelTypes,
          openedAt: opening.at,
          source: 'lkg',
        }
        setState(old => ({ ...old, key, lkgList: fallbackList }))
      } else {
        setCatalogMiss(opening)
      }
    }
    void loadLocalCatalog()
    return () => {
      closed = true
    }
  }, [key, visible, field, scope, effortKey, modelKey, !!cached, !!local?.menu, paneId])

  // 冷目录回退：仅当本地目录缺失且远端空闲独占、无待执行意图时，打开原生菜单拉取真实选项；
  // 若远端终端已独占处于本次点击对应的原生菜单（如 Effort / Select model），直接接管该实时菜单。
  useEffect(() => {
    if (
      !field || !target || !visible || !readyToLookup || changedScope || !bridge ||
      local?.menu || lookupError || reading.current || lock.current || hasPendingIntents
    ) {
      return
    }
    if (canAdoptOpenMenu) {
      void act({ op: 'open', field }, { softError: true })
      return
    }
    if (cached || catalogMiss !== opened.current) return
    if (canSelect && current.current.phase === 'idle') {
      void act({ op: 'open', field }, { softError: true })
    } else if (current.current.phase === 'idle') {
      setState(old => ({ ...old, key, lookupError: { field, reason: '暂未取得远端选项' } }))
    }
  }, [
    key,
    visible,
    field,
    scope,
    effortKey,
    readyToLookup,
    changedScope,
    canSelect,
    canAdoptOpenMenu,
    !!cached,
    catalogMiss,
    readFlight,
    lookupError,
    hasPendingIntents,
    paneId,
  ])

  // 后台意图队列排空器：按 mode -> model -> effort 串行收敛至远端 CLI
  useEffect(() => {
    if (!target || !bridge || !visible || live.current !== key || lock.current || reading.current) return
    const liveMenu = local?.menu
    const liveMenuField = local?.field
    const menuOpen = !!liveMenu && !!liveMenuField
    const adoptingOpenField =
      !rechecking && verified.current === key && !local?.readError &&
      canControl && native?.phase === 'menu'
        ? openMenuField
        : undefined
    const peek = controlOutbox.nextReady(key, true)
    const canAdoptForNext = !!adoptingOpenField && peek?.field === adoptingOpenField
    const canRun = menuOpen || canSelect || canAdoptForNext
    const next = controlOutbox.nextReady(key, canRun)
    if (!next) return

    // 若终端已有本次打开的实时原生菜单，禁止因 next 缺少 menuRevision（如 op:open 飞行期间点了 LKG 缓存项）而永久死锁：
    // 同字段直接接管该菜单并立即 apply；异字段先 cancel 关掉旧菜单再继续按序排空。
    if (menuOpen) {
      if (next.field !== liveMenuField) {
        void act({ op: 'cancel', field: liveMenuField, revision: liveMenu.revision }, { softError: true })
        return
      }
      const targetIndex =
        next.menuRevision === liveMenu.revision && next.menuIndex !== undefined
          ? next.menuIndex
          : liveMenuField === 'effort'
            ? liveMenu.choices.indexOf(next.value)
            : modelOptionIndex(liveMenu.choices, liveMenu.modelTypes, next.value)
      const started = controlOutbox.begin(next.id)
      if (!started) return
      void (async () => {
        if (targetIndex < 0 || targetIndex >= liveMenu.choices.length ||
            (next.field === 'model' && next.displayValue && next.displayValue !== (liveMenu.modelTypes?.[targetIndex] || liveMenu.choices[targetIndex]))) {
          await act({ op: 'cancel', field: liveMenuField, revision: liveMenu.revision }, { softError: true })
          controlOutbox.fail(
            started.id,
            started.field === 'effort' ? '当前模型不支持所选推理强度，请重新选择' : '当前会话未提供所选模型，请重新选择',
          )
          return
        }
        await act(
          {
            op: 'apply',
            field: liveMenuField,
            index: targetIndex,
            revision: liveMenu.revision,
          },
          { intentId: started.id, softError: true, label: started.value },
        )
      })()
      return
    }

    const started = controlOutbox.begin(next.id)
    if (!started) return

    void (async () => {
      if (started.field === 'mode') {
        if (samePermissionMode(started.value, current.current.reportedMode)) {
          controlOutbox.complete(started.id)
          return
        }
        await act(
          {
            op: 'set-mode',
            targetMode: started.value,
            expectedMode: current.current.reportedMode,
            confirmedHighRisk: started.confirmedHighRisk === true,
          },
          { intentId: started.id, softError: true },
        )
        return
      }

      if (started.menuRevision !== undefined && started.menuIndex !== undefined) {
        await act(
          {
            op: 'apply',
            field: started.field,
            index: started.menuIndex,
            revision: started.menuRevision,
          },
          { intentId: started.id, softError: true, label: started.value },
        )
        return
      }

      // 若是排队后的模型/强度选择，优先取当前最新的精确目录，确保切换模型后再切强度依然准确。
      const liveScope = current.current.scope
      const liveModel = current.current.reportedModel
      const scopeMatches =
        !!started.scope &&
        started.scope === liveScope &&
        (started.field !== 'effort' || (!!liveModel && started.model === liveModel))
      let choices = scopeMatches ? started.choices : undefined
      let types = scopeMatches ? started.modelTypes : undefined

      if (!choices?.length && liveScope) {
        const warm = preloaded.current
        if (
          warm?.key === key &&
          warm.scope === liveScope &&
          (started.field === 'model' || (!!liveModel && warm.model === liveModel)) &&
          warm.catalogs[started.field]?.length
        ) {
          choices = warm.catalogs[started.field]
          types = started.field === 'model' ? warm.modelTypes : undefined
        } else {
          const catalogReply = await bridge(target, {
            op: 'catalog',
            field: started.field,
            model: started.field === 'effort' ? liveModel || undefined : undefined,
          }).catch(() => ({} as ControlReply))
          if (live.current !== key) {
            controlOutbox.complete(started.id)
            return
          }
          if (catalogReply.choices?.length && catalogReply.scope === liveScope) {
            choices = catalogReply.choices
            types = catalogReply.modelTypes
          }
        }
      }

      if (choices?.length && liveScope) {
        const index = choices.indexOf(started.value)
        if (index < 0 || (started.field === 'model' && started.displayValue && started.displayValue !== (types?.[index] || choices[index]))) {
          controlOutbox.fail(
            started.id,
            started.field === 'effort' ? '当前模型不支持所选推理强度，请重新选择' : '远端选项已更新，请重新选择',
          )
          return
        }
        await act(
          {
            op: 'select',
            field: started.field,
            label: started.value,
            scope: liveScope,
            choices,
            modelTypes: types,
          },
          { intentId: started.id, softError: true },
        )
        return
      }

      // 缺少精确缓存时（如切到全新模型后立即切强度），原子持有锁打开原生菜单匹配并应用。
      const atomicToken = Symbol()
      if (lock.current) {
        controlOutbox.fail(started.id, '远端正在处理其他操作，请重试')
        return
      }
      lock.current = atomicToken
      let appliedMenu: { revision: string; index: number } | undefined
      try {
        const openedMenu = await bridge(target, { op: 'open', field: started.field }).catch(
          () => ({ reason: '读取远端选项失败，请重试' } as ControlReply),
        )
        if (lock.current !== atomicToken) {
          controlOutbox.complete(started.id)
          return
        }
        if (live.current !== key) {
          controlOutbox.complete(started.id)
          return
        }
        if (openedMenu.reason || !openedMenu.menu) {
          controlOutbox.fail(started.id, openedMenu.reason || '未能读取远端选项，请重试')
          return
        }
        const idx =
          started.field === 'effort'
            ? openedMenu.menu.choices.indexOf(started.value)
            : modelOptionIndex(openedMenu.menu.choices, openedMenu.menu.modelTypes, started.value)
        if (idx < 0 || (started.field === 'model' && started.displayValue &&
            started.displayValue !== (openedMenu.menu.modelTypes?.[idx] || openedMenu.menu.choices[idx]))) {
          await bridge(target, { op: 'cancel', field: started.field, revision: openedMenu.menu.revision }).catch(() => {})
          controlOutbox.fail(
            started.id,
            started.field === 'effort' ? '当前模型不支持所选推理强度，请重新选择' : '当前会话未提供所选模型，请重新选择',
          )
          return
        }
        appliedMenu = { revision: openedMenu.menu.revision, index: idx }
      } finally {
        if (lock.current === atomicToken) lock.current = undefined
      }
      if (appliedMenu) {
        await act(
          { op: 'apply', field: started.field, index: appliedMenu.index, revision: appliedMenu.revision },
          { intentId: started.id, softError: true, label: started.value },
        )
      }
    })()
  }, [key, visible, canSelect, canControl, openMenuField, native?.exclusive, native?.canControl, native?.phase, rechecking, intentState, local?.menu, local?.field, local?.pending, local?.readError, readFlight, controlOutbox])

  function choose(f: ControlField, index: number): Promise<boolean> {
    if (!key) return Promise.resolve(false)
    if (local?.menu && local.field === f) {
      const label = local.menu.choices[index]
      if (!label) return Promise.resolve(false)
      const displayValue = f === 'model' ? local.menu.modelTypes?.[index] || label : label
      controlOutbox.enqueue(key, {
        field: f,
        value: label,
        displayValue,
        menuRevision: local.menu.revision,
        menuIndex: index,
        immediate: true,
      })
      return Promise.resolve(true)
    }
    if (!cached || cached.field !== f || !cached.choices[index]) return Promise.resolve(false)
    // 禁止在审批/终端草稿/对端活跃输入下入队；多端静默共享与忙碌态均允许入队！
    if (['approval', 'draft'].includes(phase) || (!!native?.generation && !canControl)) {
      return Promise.resolve(false)
    }
    const label = cached.choices[index]
    const displayValue = f === 'model' ? cached.modelTypes?.[index] || label : label
    const openingInFlight = !!openingMenu.current && lock.current === openingMenu.current.token
    controlOutbox.enqueue(key, {
      field: f,
      value: label,
      displayValue,
      scope: cached.source === 'exact' ? cached.scope : undefined,
      model: f === 'effort' ? current.current.reportedModel || undefined : undefined,
      choices: cached.source === 'exact' ? cached.choices : undefined,
      modelTypes: cached.source === 'exact' ? cached.modelTypes : undefined,
      immediate: openingInFlight,
    })
    return Promise.resolve(true)
  }

  function selectMode(targetMode: string, confirmedHighRisk = false): boolean {
    if (!key || !knownPermissionMode(targetMode)) return false
    if (targetMode === 'bypassPermissions' && (!confirmedHighRisk || (!!native?.generation && !native.exclusive))) return false
    if (['approval', 'draft'].includes(phase) || (!!native?.generation && !canControl)) return false
    if (samePermissionMode(targetMode, mode) && !modeIntent) return true
    return !!controlOutbox.enqueue(key, {
      field: 'mode',
      value: targetMode,
      confirmedHighRisk,
    })
  }

  function cancelNative() {
    if (lock.current && openingMenu.current?.token === lock.current) openingMenu.current.closed = true
    if (local?.menu && local.field) void act({ op: 'cancel', field: local.field, revision: local.menu.revision }, { softError: true })
  }

  async function dismissRemoteMenu(): Promise<boolean> {
    if (!target || !bridge || live.current !== key) return false
    if (local?.menu && local.field) {
      return act({ op: 'cancel', field: local.field, revision: local.menu.revision }, { softError: true })
    }
    if (!openMenuField || !canControl || lock.current) return false
    const token = Symbol()
    lock.current = token
    try {
      const adopted = await bridge(target, { op: 'open', field: openMenuField }).catch(() => ({} as ControlReply))
      if (lock.current !== token || live.current !== key || !adopted.menu) return false
      const cancelled = await bridge(target, { op: 'cancel', field: openMenuField, revision: adopted.menu.revision }).catch(() => ({} as ControlReply))
      if (lock.current !== token || live.current !== key) return false
      if (!cancelled.reason) {
        setState(old => ({ ...old, key, menu: undefined, pending: false, hint: '' }))
        return true
      }
      return false
    } finally {
      if (lock.current === token) {
        lock.current = undefined
        void refresh()
      }
    }
  }

  function detachOtherClients() {
    if (!target || !bridge || live.current !== key || lock.current) return Promise.resolve(false)
    return act({ op: 'detach-peers' }, { softError: true })
  }

  function cycle(expectedMode: string) {
    if (busy || !nativeCanCycle || reportedMode !== expectedMode) return Promise.resolve(false)
    return act({ op: 'cycle', confirmed: true, expectedMode })
  }

  function retryIntent(f: IntentField) {
    return controlOutbox.retry(f)
  }

  function retryAllFailed() {
    for (const item of failedIntents) controlOutbox.retry(item.field)
  }

  function dismissIntent(f: IntentField) {
    controlOutbox.dismiss(f)
  }

  function dismissAllIntents() {
    controlOutbox.dismissAll(key)
  }

  const nativeQuota = native?.quotas
  const relayQuota = visible ? sample?.quotas : undefined
  const quotas = nativeQuota && (!relayQuota || nativeQuota.sampledAt >= relayQuota.sampledAt) ? nativeQuota : relayQuota
  // 已按本条连接验证的回传可以先展示。独占写入和原生菜单仍然需要远端确认。
  const contextView = native || (sample || footer ? { phase: 'unknown' as const, exclusive: false } : undefined)
  const context = composerContext(
    contextView && screen?.key === key && percent != null && screenAt! >= (native?.nativeContext?.sampledAt ?? 0)
      ? { ...contextView, nativeContext: { source: 'screen', percent, sampledAt: screenAt! } }
      : contextView,
    sample?.usage,
    Date.now(),
  )

  const menu = local?.menu
  const choices = menu && field === local?.field ? menu.choices : cached?.choices
  const modelTypes = field === 'model' ? (menu && field === local?.field ? menu.modelTypes : cached?.modelTypes) : undefined
  const confirmed = local?.modelChoice
  const modelLabel =
    activeModelIntent
      ? activeModelIntent.value
      : confirmed?.scope === scope && reportedModel && confirmed.model === modelName(reportedModel)
        ? confirmed.label
        : reportedModel
  const checked =
    menu && field === local?.field
      ? menu.checked
      : choices &&
        (field === 'effort'
          ? choices.findIndex(label => label === effort)
          : modelOptionIndex(choices, modelTypes, modelLabel))

  return {
    phase,
    context,
    quotas,
    model,
    reportedModel,
    effort,
    effortDisplay,
    mode,
    reportedMode,
    availableModes: local?.availableModes,
    intents,
    hasPendingIntents,
    failedIntents,
    retryIntent,
    retryAllFailed,
    dismissIntent,
    dismissAllIntents,
    refresh,
    needsNative: verified.current !== key || !native || modelChanged || !!local?.previousMode,
    canCycle: nativeCanCycle,
    canSelect,
    canControl,
    openMenuField,
    canAdoptOpenMenu,
    canQueueControls:
      !['approval', 'draft'].includes(phase) && !(!!native?.generation && !canControl) && !local?.readError,
    rechecking: rechecking || coldBootGrace,
    canRead: !!bridge && !!target,
    retry: () => refresh(undefined, true),
    readError: effectiveReadError,
    menu,
    scope: menu ? local?.menuScope : scope,
    cached: !!cached,
    catalogSource: menu ? undefined : cached?.source,
    choices,
    modelTypes,
    checked,
    changedScope,
    listNotice: cached?.notice,
    pending: local?.pending,
    hint: local?.hint,
    lookupError,
    loadingOptions: !!local?.pending && !!lock.current && openingMenu.current?.token === lock.current,
    shared: !!native?.generation && !local?.readError && !native.exclusive,
    attachedClients: native?.attachedClients,
    peerIdleSeconds: native?.peerIdleSeconds,
    read: !!local?.read,
    choose,
    selectMode,
    cancelNative,
    dismissRemoteMenu,
    detachOtherClients,
    canDismissMenu: !local?.pending && (!!local?.menu || (!!openMenuField && canControl && phase === 'menu')),
    cycle,
    openNative: (f: ControlField) => (canSelect || (canAdoptOpenMenu && openMenuField === f)) && act({ op: 'open', field: f }, { softError: true }),
    fallback,
    blocked,
    extendedKeys: native?.extendedKeys === true,
    localInput: localInput?.key === key ? localInput.input : undefined,
    queueDrain,
    queueDrainReason,
    takeQueueDrain,
    queueBusyAt: native?.generation && native.phase === phase && (phase === 'busy' || phase === 'approval') ? nativeAt : undefined,
    lockedNow: () => {
      if (takeQueueDrain(0, false)) return false
      if (live.current === key && !document.hidden) void refresh()
      return true
    },
  }
}
