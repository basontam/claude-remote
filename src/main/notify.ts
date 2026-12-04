import { BrowserWindow, ipcMain, Notification, WebContentsView } from 'electron'
import { join } from 'node:path'
import type { BallEvent } from '../shared/notification'

const pendingToasts = new Set<Notification>()

export function showToast(title: string, body: string, onClick?: () => void, silent = false): void {
  let toast: Notification | undefined
  try {
    if (!Notification.isSupported()) return
    toast = new Notification({ title, body, silent })
    if (onClick) {
      const current = toast
      const release = () => { pendingToasts.delete(current) }
      pendingToasts.add(current)
      current.once('close', release)
      current.once('failed', release)
      current.once('click', () => { release(); onClick() })
    }
    toast.show()
  } catch (error) {
    if (toast) pendingToasts.delete(toast)
    console.warn('系统通知投递失败', error)
  }
}

type Notice = { event: BallEvent; dark: boolean }
let active: { view: WebContentsView; notice: Notice; open: () => void; close: () => void } | undefined
let timer: NodeJS.Timeout | undefined

export function closeAppNotice(id?: number) {
  if (id == null || active?.notice.event.id === id) active?.close()
}

// 只允许当前通知视图操作它实际显示的消息。
ipcMain.handle('ball:notice', (e, action: 'read' | 'close' | 'open', id?: number) => {
  if (!active || e.sender !== active.view.webContents) return
  if (action === 'read') return active.notice
  if (active.notice.event.id !== id) return
  const { open, close } = active
  close()
  if (action === 'open') open()
})

export function showAppNotice(main: BrowserWindow, notice: Notice, open: () => void) {
  if (active) {
    active.notice = notice
    active.open = open
    active.view.webContents.send('ball:noticeChanged', notice)
  } else {
    const view = new WebContentsView({ webPreferences: {
      preload: join(__dirname, '../preload/floatingBall.cjs'), sandbox: true, contextIsolation: true,
    } })
    view.setBackgroundColor('#00000000')
    const place = () => {
      const [width, height] = main.getContentSize()
      const w = Math.min(310, width)
      view.setBounds({ x: width - w, y: Math.min(42, Math.max(0, height - 126)), width: w, height: Math.min(126, height) })
    }
    const close = () => {
      clearTimeout(timer)
      active = undefined
      main.removeListener('resize', place)
      main.removeListener('closed', close)
      main.removeListener('hide', close)
      if (!main.isDestroyed()) main.contentView.removeChildView(view)
      if (!view.webContents.isDestroyed()) view.webContents.close()
    }
    active = { view, notice, open, close }
    main.contentView.addChildView(view)
    main.on('resize', place)
    main.once('closed', close)
    main.once('hide', close)
    place()
    const url = process.env.ELECTRON_RENDERER_URL
    const loaded = url ? view.webContents.loadURL(url + '/floatingBall.html?notice') :
      view.webContents.loadFile(join(__dirname, '../renderer/floatingBall.html'), { search: 'notice' })
    void loaded.catch(() => { if (active?.view === view) close() })
  }
  clearTimeout(timer)
  timer = setTimeout(() => closeAppNotice(notice.event.id), 6000)
}
