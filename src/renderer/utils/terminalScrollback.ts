interface BufferView {
  serialize(): string
  ready(): boolean
  pending(): Promise<void> | undefined
}

type BufferSnapshot = { revision: number; content: string }
type SaveBuffer = (key: string, content: string) => Promise<boolean>

/** 每个终端独立维护缓冲版本，跨分屏重挂载保留其提交顺序。 */
export class TerminalScrollback {
  private revision = 0
  private committed = 0
  private snapshot?: BufferSnapshot
  private view?: BufferView
  private writing?: Promise<void>

  attach(view: BufferView) {
    this.view = view
  }

  detach(view: BufferView, retain: boolean) {
    if (this.view !== view) return
    try {
      if (retain) this.readSnapshot()
    } finally {
      this.view = undefined
    }
  }

  get cachedContent() {
    return this.snapshot?.content
  }

  changed() {
    this.revision++
  }

  private readSnapshot(): BufferSnapshot | undefined {
    if (this.snapshot?.revision === this.revision) return this.snapshot
    if (!this.view?.ready()) return
    const revision = this.revision
    return this.snapshot = { revision, content: this.view.serialize() }
  }

  async flush(key: string, save: SaveBuffer) {
    for (;;) {
      const pending = this.view?.pending()
      if (pending) await pending
      if (!this.writing) break
      // 等待并发保存完成。失败时由本次请求重试，成功时重新比较版本。
      await this.writing.catch(() => {})
    }
    if (this.revision === this.committed) return
    const snapshot = this.readSnapshot()
    if (!snapshot) return
    const writing = Promise.resolve().then(async () => {
      if (!await save(key, snapshot.content)) throw new Error('终端输出保存失败')
      this.committed = snapshot.revision
    })
    this.writing = writing
    try {
      await writing
    } finally {
      this.writing = undefined
    }
  }
}

export const terminalScrollbacks = new Map<number, TerminalScrollback>()

