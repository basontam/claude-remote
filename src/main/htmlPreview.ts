import { protocol, session, type Session, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'

const SCHEME = 'ttmux-preview'
const BROWSER = 'persist:ttmux-browser'
export const MAX_PREVIEW_BYTES = 8 * 1024 * 1024
const assets: Record<string, string> = {
  '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.avif': 'image/avif',
  '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
}
const headers = {
  'Content-Security-Policy': "sandbox allow-same-origin; default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
  'X-DNS-Prefetch-Control': 'off',
}
interface Source {
  entry: string
  read: (relative: string, signal: AbortSignal) => Promise<Buffer>
  validate?: () => Promise<void>
  lifetime?: AbortSignal
}
interface Lease { owner: WebContents; url: string; partition: string; ses: Session; dispose: () => void; guest?: WebContents }
const leases = new Map<string, Lease>()

export function registerHtmlPreviewScheme() {
  protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: { standard: true, secure: true, corsEnabled: true } }])
}

export function previewResource(raw: string, id: string, entry: string) {
  try {
    const url = new URL(raw)
    if (url.protocol !== SCHEME + ':' || url.host !== id || url.username || url.password) return
    const parts = url.pathname.slice(1).split('/').map(decodeURIComponent)
    if (parts.some(p => !p || p === '.' || p === '..' || /[\\/\x00-\x1f\x7f]/.test(p))) return
    const path = parts.join('/')
    const mime = path === entry ? 'text/html' : assets[posix.extname(path).toLowerCase()]
    if (mime && path.length <= 4096) return {path, mime}
  } catch { /* invalid URL or percent encoding */ }
}
function fail(status: number, text: string) {
  return new Response(text, {status, headers: {...headers, 'Content-Type':'text/plain; charset=utf-8'}})
}

export function createHtmlPreview(owner: WebContents, source: Source) {
  if (!/^[^\\/\x00-\x1f\x7f]+\.html?$/i.test(source.entry)) throw Error('请选择 HTML 文件')
  if (leases.size >= 96) throw Error('打开的预览过多，请先关闭部分预览标签')
  source.lifetime?.throwIfAborted()
  if (owner.isDestroyed()) throw Error('原工作区已关闭')
  const id = randomUUID(), partition = `${SCHEME}-${id}`, url = `${SCHEME}://${id}/${encodeURIComponent(source.entry)}`
  const ses = session.fromPartition(partition, {cache:false})
  const controller = new AbortController()
  let reads = 0, total = 0, running = 0
  const queue: Array<() => void> = []
  const revoke = () => {
    controller.abort()
    const guest = leases.get(id)?.guest
    if (guest && !guest.isDestroyed()) void guest.loadURL(url).catch(() => {})
  }
  const dispose = () => {
    leases.delete(id)
    controller.abort()
    source.lifetime?.removeEventListener('abort', revoke)
    ses.protocol.unhandle(SCHEME)
    ses.webRequest.onBeforeRequest((_d, cb) => cb({cancel: true}))
    void ses.clearStorageData().catch(() => {})
  }
  const lease: Lease = {owner, url, partition, ses, dispose}
  const validate = async () => {
    try { await source.validate?.() } catch (err) {
      if (!controller.signal.aborted) revoke()
      throw err
    }
  }
  leases.set(id, lease)
  source.lifetime?.addEventListener('abort', revoke, {once:true})
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false))
  ses.setPermissionCheckHandler(() => false)
  ses.setDevicePermissionHandler(() => false)
  ses.on('will-download', e => e.preventDefault())
  ses.webRequest.onBeforeRequest((d, cb) => {
    const res = previewResource(d.url, id, source.entry)
    const valid = res && (d.resourceType === 'mainFrame' ? res.path === source.entry :
      res.path !== source.entry && ['stylesheet','image','font'].includes(d.resourceType))
    cb({cancel: d.method !== 'GET' || !valid})
  })
  ses.protocol.handle(SCHEME, async request => {
    const res = previewResource(request.url, id, source.entry)
    if (!res || request.method !== 'GET') return fail(403, '不允许读取此资源')
    if (controller.signal.aborted) return fail(410, '预览已失效，请从原会话重新打开')
    if (++reads > 256 || total >= 32 * 1024 * 1024) return fail(413, '本次页面预览资源已达上限')
    if (running >= 4) await new Promise<void>(resolve => queue.push(resolve))
    ++running
    try {
      controller.signal.throwIfAborted()
      await validate()
      controller.signal.throwIfAborted()
      const bytes = await source.read(res.path, controller.signal)
      await validate()
      controller.signal.throwIfAborted()
      if (bytes.length > MAX_PREVIEW_BYTES || total + bytes.length > 32 * 1024 * 1024) return fail(413, '文件超过预览上限')
      total += bytes.length
      return new Response(new Uint8Array(bytes), {headers: {...headers, 'Content-Type':res.mime}})
    } catch {
      return controller.signal.aborted ? fail(410, '预览已失效，请从原会话重新打开') : fail(404, '不能读取此文件，请查看源码或重新打开交付物')
    } finally {
      --running
      queue.shift()?.()
    }
  })
  return {id, url, partition}
}

export function releaseHtmlPreview(owner: WebContents, id: string) {
  const lease = leases.get(id)
  if (lease?.owner === owner) lease.dispose()
}

export function attachBrowserGuests(owner: WebContents) {
  const clear = () => { for (const lease of leases.values()) if (lease.owner === owner) lease.dispose() }
  owner.once('destroyed', clear)
  owner.on('render-process-gone', clear)
  owner.on('did-start-navigation', e => { if (e.isMainFrame && !e.isSameDocument) clear() })
  owner.on('will-attach-webview', (e, prefs, params) => {
    const partition = params.partition || prefs.partition
    const lease = partition?.startsWith(SCHEME + '-') ? leases.get(partition.slice(SCHEME.length + 1)) : undefined
    if (partition !== BROWSER && (!lease || lease.owner !== owner || lease.url !== params.src)) return e.preventDefault()
    delete prefs.preload
    prefs.nodeIntegration = false
    prefs.nodeIntegrationInSubFrames = false
    prefs.nodeIntegrationInWorker = false
    prefs.webviewTag = false
    prefs.webSecurity = true
    prefs.sandbox = true
    prefs.contextIsolation = true
    if (lease) {
      prefs.javascript = false
      prefs.plugins = false
      prefs.devTools = false
      prefs.navigateOnDragDrop = false
      prefs.allowRunningInsecureContent = false
    }
  })
  owner.on('did-attach-webview', (_e, guest) => {
    const ordinary = guest.session === session.fromPartition(BROWSER)
    guest.setWindowOpenHandler(({url}) => {
      if (ordinary && guest.hostWebContents === owner && !owner.isDestroyed() && /^https?:\/\//i.test(url)) {
        owner.send('browser:open-tab', {guestId:guest.id, url})
      }
      return {action:'deny'}
    })
    if (ordinary) return
    const lease = [...leases.values()].find(l => l.owner === owner && l.ses === guest.session)
    if (!lease || (lease.guest && !lease.guest.isDestroyed())) { guest.close(); return }
    lease.guest = guest
    guest.on('will-frame-navigate', e => {
      if (!e.isMainFrame || e.url.split('#')[0] !== lease.url) e.preventDefault()
    })
    guest.on('will-redirect', e => e.preventDefault())
  })
}
