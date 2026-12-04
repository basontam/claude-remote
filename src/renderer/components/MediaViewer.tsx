import React, { useEffect, useState } from 'react'

interface Props {
  filePath: string
  kind: 'image' | 'video' | 'audio'
}

const MIME_MAP: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
  svg: 'image/svg+xml', ico: 'image/x-icon', avif: 'image/avif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac',
}

export default function MediaViewer({ filePath, kind }: Props) {
  const [dataUrl, setDataUrl] = useState<string>('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>('')

  useEffect(() => {
    setLoading(true)
    setError('')
    setDataUrl('')

    let cancelled = false
    let createdUrl: string | null = null

    ;(async () => {
      try {
        const buf = await window.ttmux?.fs?.readFileBuffer(filePath)
        if (cancelled) return
        if (!buf) throw new Error('无法读取文件')

        const ext = filePath.split('.').pop()?.toLowerCase() || ''
        const mime = MIME_MAP[ext] || (kind === 'image' ? 'image/png' : 'application/octet-stream')

        // 用 Blob URL 而不是 dataURL（性能更好，尤其大文件）
        const blob = new Blob([buf], { type: mime })
        createdUrl = URL.createObjectURL(blob)
        if (!cancelled) setDataUrl(createdUrl)
      } catch {
        if (!cancelled) setError('无法读取媒体文件，请检查文件是否存在及读取权限。')
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()

    return () => {
      cancelled = true
      if (createdUrl) URL.revokeObjectURL(createdUrl)
    }
  }, [filePath, kind])

  if (loading) return <div className="p-4 text-text-muted text-sm" role="status">正在读取媒体文件…</div>
  if (error) return <div className="p-4 text-text-primary text-sm" role="alert">{error}</div>

  const fileName = filePath.split(/[\\/]/).pop()
  const decodeError = () => setError('无法播放或显示此文件，请使用支持该编码的应用打开。')

  if (kind === 'image') {
    return (
      <div className="h-full flex items-center justify-center bg-term-bg overflow-auto p-4">
        <img
          src={dataUrl}
          alt={fileName}
          onError={decodeError}
          className="max-w-full max-h-full object-contain"
          style={{ imageRendering: 'auto' }}
        />
      </div>
    )
  }

  if (kind === 'video') {
    return (
      <div className="h-full flex items-center justify-center bg-term-bg p-4">
        <video src={dataUrl} onError={decodeError} controls className="max-w-full max-h-full" />
      </div>
    )
  }

  return (
    <div className="h-full flex items-center justify-center bg-term-bg p-4">
      <div className="text-center w-full max-w-md">
        <div className="text-4xl mb-4">🎵</div>
        <div className="text-sm text-text-muted mb-3 truncate">{filePath.split(/[\\/]/).pop()}</div>
        <audio src={dataUrl} onError={decodeError} controls className="w-full" />
      </div>
    </div>
  )
}


