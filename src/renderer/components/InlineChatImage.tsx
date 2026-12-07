import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|avif)(?:[?#].*)?$/i

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
  avif: 'image/avif',
}

const MAX_DATA_URL_BYTES = 4 * 1024 * 1024
const IMAGE_CACHE = new Map<string, string>()

function cacheImageUrl(key: string, url: string) {
  IMAGE_CACHE.delete(key)
  IMAGE_CACHE.set(key, url)
  if (IMAGE_CACHE.size > 140) {
    const oldest = IMAGE_CACHE.keys().next().value
    if (oldest) IMAGE_CACHE.delete(oldest)
  }
}

export function isPreviewableImagePath(path: string): boolean {
  return IMAGE_EXT_RE.test(path.trim())
}

function guessMime(path: string): string {
  const clean = path.split(/[?#]/)[0]
  const base = clean.split(/[\\/]/).pop() || clean
  const ext = base.includes('.') ? base.split('.').pop()?.toLowerCase() || '' : ''
  return IMAGE_MIME[ext] || 'image/png'
}

function toUint8Array(buf: unknown): Uint8Array | null {
  if (!buf) return null
  if (buf instanceof Uint8Array) return buf
  if (ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  if (buf instanceof ArrayBuffer) return new Uint8Array(buf)
  return null
}

function bytesToDataUrl(bytes: Uint8Array, mime: string): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return `data:${mime};base64,${btoa(binary)}`
}

export async function readLocalImageUrl(localPath: string): Promise<{ url: string; revoke: boolean } | null> {
  if (!localPath || !window.ttmux?.fs?.readFileBuffer) return null
  const raw = await window.ttmux.fs.readFileBuffer(localPath)
  const bytes = toUint8Array(raw)
  if (!bytes || bytes.byteLength === 0) return null
  const mime = guessMime(localPath)
  if (bytes.byteLength <= MAX_DATA_URL_BYTES) {
    return { url: bytesToDataUrl(bytes, mime), revoke: false }
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const blob = new Blob([copy], { type: mime })
  return { url: URL.createObjectURL(blob), revoke: true }
}

export async function loadRemotePreviewImageUrl(params: {
  ptyId: number
  directoryKey: string
  relPath: string
  projectRoot?: string
}): Promise<{ url: string; revoke: boolean } | null> {
  const cacheKey = `remote:${params.directoryKey}:${params.projectRoot || ''}:${params.relPath}`
  const cached = IMAGE_CACHE.get(cacheKey)
  if (cached) return { url: cached, revoke: false }

  if (!window.ttmux?.remote?.files) return null
  const reqId = `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const res = await window.ttmux.remote.files(
    params.ptyId,
    params.directoryKey,
    reqId,
    'preview',
    params.relPath,
    0,
    params.projectRoot,
  )
  if (typeof res === 'string' && res) {
    const loaded = await readLocalImageUrl(res)
    if (loaded && !loaded.revoke) cacheImageUrl(cacheKey, loaded.url)
    return loaded
  }
  if (res && typeof res === 'object' && typeof (res as { image?: unknown }).image === 'string') {
    const img = (res as { image: string }).image
    cacheImageUrl(cacheKey, img)
    return { url: img, revoke: false }
  }
  return null
}

export async function loadLocalCachedImageUrl(localPath: string): Promise<{ url: string; revoke: boolean } | null> {
  const cacheKey = `local:${localPath}`
  const cached = IMAGE_CACHE.get(cacheKey)
  if (cached) return { url: cached, revoke: false }
  const loaded = await readLocalImageUrl(localPath)
  if (loaded && !loaded.revoke) cacheImageUrl(cacheKey, loaded.url)
  return loaded
}

interface Props {
  alt?: string
  title?: string
  cacheKey: string
  load?: () => Promise<{ url: string; revoke: boolean } | null>
  onOpenInspector?: () => void
  fallbackText?: string
}

export default function InlineChatImage({ alt, title, cacheKey, load, onOpenInspector, fallbackText }: Props) {
  const [url, setUrl] = useState<string>(() => IMAGE_CACHE.get(cacheKey) || '')
  const [failed, setFailed] = useState(false)
  const [lightbox, setLightbox] = useState(false)
  const [zoom, setZoom] = useState(1)
  const loadRef = useRef(load)
  loadRef.current = load
  const hasLoader = Boolean(load)

  useEffect(() => {
    const loader = loadRef.current
    if (!loader) return
    let alive = true
    let objectUrlToRevoke: string | null = null
    setFailed(false)
    void loader()
      .then(result => {
        if (!alive) {
          if (result?.revoke && result.url) URL.revokeObjectURL(result.url)
          return
        }
        if (result?.url) {
          if (result.revoke) objectUrlToRevoke = result.url
          setUrl(result.url)
        } else {
          setFailed(true)
        }
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
      if (objectUrlToRevoke) URL.revokeObjectURL(objectUrlToRevoke)
    }
  }, [cacheKey, hasLoader])

  useEffect(() => {
    if (!lightbox) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setLightbox(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [lightbox])

  const label = alt || fallbackText || '图片'

  if (!url || failed) {
    if (onOpenInspector) {
      return (
        <button type="button" className="chat-path chat-img-fallback" title={title || label} onClick={onOpenInspector}>
          🖼 {label}
        </button>
      )
    }
    return (
      <span className="md-img-chip" title={title || label}>
        🖼 {label}
      </span>
    )
  }

  const zoomOut = () => setZoom(z => Math.max(0.4, Math.round((z - 0.2) * 100) / 100))
  const zoomIn = () => setZoom(z => Math.min(3, Math.round((z + 0.2) * 100) / 100))

  return (
    <>
      <span className="chat-inline-img-wrap">
        <button
          type="button"
          className="chat-inline-img-btn"
          title={title ? `${title}（点击放大预览）` : '点击放大预览'}
          onClick={() => {
            setZoom(1)
            setLightbox(true)
          }}
        >
          <img
            src={url}
            alt={label}
            className="chat-inline-img"
            loading="lazy"
            onError={() => setFailed(true)}
          />
          <span className="chat-inline-img-caption">{label}</span>
        </button>
        {onOpenInspector && (
          <button
            type="button"
            className="chat-inline-img-open"
            title="在侧栏文件树中打开"
            onClick={onOpenInspector}
          >
            侧栏打开
          </button>
        )}
      </span>

      {lightbox &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="chat-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label={label}
            onClick={() => setLightbox(false)}
          >
            <div className="chat-lightbox-inner" onClick={e => e.stopPropagation()}>
              <div className="chat-lightbox-bar">
                <span className="chat-lightbox-title" title={title || label}>
                  {label}
                </span>
                <div className="chat-lightbox-actions">
                  <button type="button" onClick={zoomOut} aria-label="缩小">
                    −
                  </button>
                  <button type="button" onClick={() => setZoom(1)}>
                    {Math.round(zoom * 100)}%
                  </button>
                  <button type="button" onClick={zoomIn} aria-label="放大">
                    +
                  </button>
                  {onOpenInspector && (
                    <button
                      type="button"
                      onClick={() => {
                        setLightbox(false)
                        onOpenInspector()
                      }}
                    >
                      侧栏打开
                    </button>
                  )}
                  <button
                    type="button"
                    className="chat-lightbox-close"
                    onClick={() => setLightbox(false)}
                    aria-label="关闭"
                  >
                    ✕
                  </button>
                </div>
              </div>
              <div className="chat-lightbox-body">
                <img
                  src={url}
                  alt={label}
                  className="chat-lightbox-img"
                  style={zoom !== 1 ? { transform: `scale(${zoom})`, transformOrigin: 'center center' } : undefined}
                />
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  )
}
