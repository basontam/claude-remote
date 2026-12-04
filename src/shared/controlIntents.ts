import type { ModelTypes } from './sessionControls'

export type IntentField = 'mode' | 'model' | 'effort'
export type IntentStatus = 'debouncing' | 'queued' | 'syncing' | 'failed'

export const INTENT_EXECUTION_ORDER: readonly IntentField[] = ['mode', 'model', 'effort']

export interface ControlIntent {
  id: number
  field: IntentField
  /** model: 选项 label；effort: low|medium|high|xhigh|max；mode: 目标权限模式 */
  value: string
  /** 乐观展示用的型号或标签，避免切换期间按钮闪回未确认态 */
  displayValue?: string
  scope?: string
  model?: string
  choices?: string[]
  modelTypes?: ModelTypes
  /** 若用户在已打开的原生菜单内点选，记录修订号与索引以便直达 apply */
  menuRevision?: string
  menuIndex?: number
  /** 仅切换至 bypassPermissions 时必须显式为 true */
  confirmedHighRisk?: boolean
  status: IntentStatus
  createdAt: number
  readyAt: number
  connectionKey: string
  error?: string
  landedOnHighRisk?: boolean
}

export interface EnqueueIntentInput {
  field: IntentField
  value: string
  displayValue?: string
  scope?: string
  model?: string
  choices?: string[]
  modelTypes?: ModelTypes
  menuRevision?: string
  menuIndex?: number
  confirmedHighRisk?: boolean
  /** 跳过防抖直接入队（如原生菜单点击或手动重试） */
  immediate?: boolean
}

export interface ControlOutboxSnapshot {
  connectionKey: string
  intents: Partial<Record<IntentField, ControlIntent>>
  syncingField?: IntentField
  syncingId?: number
}

/**
 * 配置意图队列（Control Outbox）：
 * - 同字段 Last-Write-Wins 防抖合并（默认 150ms），避免手快连点触发多次远端切换
 * - 跨字段固定按 mode -> model -> effort 串行收敛（强度依赖当前模型）
 * - 支持 AI 忙碌期间预设意图，空闲后自动按序排空
 * - 连接或会话切换时自动作废，杜绝跨会话串写
 */
export class ControlOutbox {
  private sequence = 0
  private listeners = new Set<() => void>()
  private activeSync?: { id: number; field: IntentField; connectionKey: string }
  private snapshot: ControlOutboxSnapshot = { connectionKey: '', intents: {} }

  constructor(
    private readonly debounceMs = 150,
    private readonly now: () => number = Date.now,
  ) {}

  get = (): ControlOutboxSnapshot => this.snapshot

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private publish(next: ControlOutboxSnapshot): void {
    this.snapshot = next
    for (const notify of this.listeners) notify()
  }

  reset(connectionKey: string): void {
    if (
      this.snapshot.connectionKey === connectionKey &&
      !this.activeSync &&
      Object.keys(this.snapshot.intents).length === 0
    ) {
      return
    }
    this.activeSync = undefined
    this.publish({ connectionKey, intents: {} })
  }

  enqueue(connectionKey: string, input: EnqueueIntentInput): ControlIntent | undefined {
    if (!connectionKey) return
    if (input.field === 'mode' && input.value === 'bypassPermissions' && input.confirmedHighRisk !== true) {
      return
    }
    if (this.snapshot.connectionKey !== connectionKey) {
      this.activeSync = undefined
      this.snapshot = { connectionKey, intents: {} }
    }
    const createdAt = this.now()
    const immediate = input.immediate === true || this.debounceMs <= 0
    const intent: ControlIntent = {
      id: ++this.sequence,
      field: input.field,
      value: input.value,
      displayValue: input.displayValue,
      scope: input.scope,
      model: input.model,
      choices: input.choices ? [...input.choices] : undefined,
      modelTypes: input.modelTypes ? [...input.modelTypes] : undefined,
      menuRevision: input.menuRevision,
      menuIndex: input.menuIndex,
      confirmedHighRisk: input.confirmedHighRisk,
      status: immediate ? 'queued' : 'debouncing',
      createdAt,
      readyAt: immediate ? createdAt : createdAt + this.debounceMs,
      connectionKey,
    }
    this.publish({
      ...this.snapshot,
      connectionKey,
      intents: { ...this.snapshot.intents, [input.field]: intent },
    })
    return intent
  }

  promoteReady(connectionKey: string): boolean {
    if (this.snapshot.connectionKey !== connectionKey) return false
    const now = this.now()
    let changed = false
    const nextIntents: Partial<Record<IntentField, ControlIntent>> = { ...this.snapshot.intents }
    for (const field of INTENT_EXECUTION_ORDER) {
      const item = nextIntents[field]
      if (item && item.status === 'debouncing' && now >= item.readyAt) {
        nextIntents[field] = { ...item, status: 'queued' }
        changed = true
      }
    }
    if (changed) {
      this.publish({ ...this.snapshot, intents: nextIntents })
    }
    return changed
  }

  nextDebounceDelay(connectionKey: string): number | undefined {
    if (this.snapshot.connectionKey !== connectionKey) return
    const now = this.now()
    let min: number | undefined
    for (const field of INTENT_EXECUTION_ORDER) {
      const item = this.snapshot.intents[field]
      if (item?.status === 'debouncing') {
        const delay = Math.max(0, item.readyAt - now)
        min = min === undefined ? delay : Math.min(min, delay)
      }
    }
    return min
  }

  nextReady(connectionKey: string, canRun: boolean): ControlIntent | undefined {
    if (!canRun || this.activeSync || this.snapshot.connectionKey !== connectionKey) return
    const now = this.now()
    for (const field of INTENT_EXECUTION_ORDER) {
      const item = this.snapshot.intents[field]
      if (!item) continue
      if (item.status === 'queued' || (item.status === 'debouncing' && now >= item.readyAt)) {
        return item
      }
    }
    return
  }

  begin(id: number): ControlIntent | undefined {
    if (this.activeSync) return
    for (const field of INTENT_EXECUTION_ORDER) {
      const item = this.snapshot.intents[field]
      if (item?.id === id && (item.status === 'queued' || item.status === 'debouncing')) {
        const running: ControlIntent = { ...item, status: 'syncing', error: undefined, landedOnHighRisk: undefined }
        this.activeSync = { id, field, connectionKey: item.connectionKey }
        this.publish({
          ...this.snapshot,
          intents: { ...this.snapshot.intents, [field]: running },
          syncingField: field,
          syncingId: id,
        })
        return running
      }
    }
    return
  }

  complete(id: number): void {
    const active = this.activeSync?.id === id ? this.activeSync : undefined
    if (active) this.activeSync = undefined
    let changed = !!active
    const nextIntents: Partial<Record<IntentField, ControlIntent>> = { ...this.snapshot.intents }
    for (const field of INTENT_EXECUTION_ORDER) {
      if (nextIntents[field]?.id === id) {
        delete nextIntents[field]
        changed = true
      }
    }
    if (changed) {
      this.publish({
        ...this.snapshot,
        intents: nextIntents,
        syncingField: this.activeSync?.field,
        syncingId: this.activeSync?.id,
      })
    }
  }

  fail(id: number, error: string, landedOnHighRisk = false): void {
    const active = this.activeSync?.id === id ? this.activeSync : undefined
    if (active) this.activeSync = undefined
    let changed = !!active
    const nextIntents: Partial<Record<IntentField, ControlIntent>> = { ...this.snapshot.intents }
    for (const field of INTENT_EXECUTION_ORDER) {
      const item = nextIntents[field]
      if (item?.id === id) {
        nextIntents[field] = {
          ...item,
          status: 'failed',
          error,
          ...(landedOnHighRisk ? { landedOnHighRisk: true } : {}),
        }
        changed = true
      }
    }
    if (changed) {
      this.publish({
        ...this.snapshot,
        intents: nextIntents,
        syncingField: this.activeSync?.field,
        syncingId: this.activeSync?.id,
      })
    }
  }

  retry(field: IntentField): boolean {
    const item = this.snapshot.intents[field]
    if (!item || item.status !== 'failed') return false
    const now = this.now()
    const next: ControlIntent = {
      ...item,
      id: ++this.sequence,
      status: 'queued',
      readyAt: now,
      error: undefined,
      landedOnHighRisk: undefined,
      menuRevision: undefined,
      menuIndex: undefined,
    }
    this.publish({
      ...this.snapshot,
      intents: { ...this.snapshot.intents, [field]: next },
    })
    return true
  }

  dismiss(field: IntentField): void {
    const item = this.snapshot.intents[field]
    if (!item) return
    if (this.activeSync?.id === item.id) return
    const nextIntents: Partial<Record<IntentField, ControlIntent>> = { ...this.snapshot.intents }
    delete nextIntents[field]
    this.publish({ ...this.snapshot, intents: nextIntents })
  }

  dismissAll(connectionKey?: string): void {
    if (connectionKey && this.snapshot.connectionKey !== connectionKey) return
    const nextIntents: Partial<Record<IntentField, ControlIntent>> = {}
    for (const field of INTENT_EXECUTION_ORDER) {
      const item = this.snapshot.intents[field]
      if (item && this.activeSync?.id === item.id) {
        nextIntents[field] = item
      }
    }
    this.publish({ ...this.snapshot, intents: nextIntents })
  }

  hasPending(connectionKey: string): boolean {
    if (this.snapshot.connectionKey !== connectionKey) return false
    if (this.activeSync?.connectionKey === connectionKey) return true
    return INTENT_EXECUTION_ORDER.some(field => {
      const status = this.snapshot.intents[field]?.status
      return status === 'debouncing' || status === 'queued' || status === 'syncing'
    })
  }

  failedIntents(connectionKey: string): ControlIntent[] {
    if (this.snapshot.connectionKey !== connectionKey) return []
    const result: ControlIntent[] = []
    for (const field of INTENT_EXECUTION_ORDER) {
      const item = this.snapshot.intents[field]
      if (item?.status === 'failed') result.push(item)
    }
    return result
  }
}
