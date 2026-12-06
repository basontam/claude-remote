import { deliveryReference, type DeliveryReference } from '../components/fileReference'

export interface UserAttachment {
  path: string
  name: string
  displayName: string
  photo: boolean
  photoIndex: number
  ref: DeliveryReference | null
}

export interface ParsedUserMessage {
  body: string
  files: UserAttachment[]
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|heic|heif|bmp|svg)$/i

export function isImageFileName(name: string): boolean {
  return IMAGE_EXT_RE.test(name)
}

/**
 * 解析用户消息中附带的 `.tmp/` 上传附件：
 * - 图片统一命名为「图片1」「图片2」……（按消息中出现顺序编号）
 * - 非图片文件保留原始文件名
 */
export function parseUserAttachments(text: string, cwd: string, root: string): ParsedUserMessage {
  if (!text || !text.includes('/.tmp/')) {
    return { body: text, files: [] }
  }
  const files: UserAttachment[] = []
  let photoSeq = 0
  const body = text.replace(/"((?:\\"|[^"\n])+)"/g, (original: string, quoted: string): string => {
    const path = quoted.replace(/\\"/g, '"')
    const idx = path.lastIndexOf('/.tmp/')
    if (idx < 0) return original
    const name = path.slice(idx + '/.tmp/'.length)
    if (!name || /[\/\\\x00-\x1f\x7f]/.test(name) || name === '.' || name === '..') return original
    const prefix = path.slice(0, idx)
    if (!prefix.startsWith('/workspace') && !prefix.startsWith('/opt/claude-code/workspace')) return original
    const photo = isImageFileName(name)
    const photoIndex = photo ? ++photoSeq : 0
    const ref = deliveryReference(path, cwd || root, root)
    files.push({
      path,
      name,
      displayName: photo ? `图片${photoIndex}` : name,
      photo,
      photoIndex,
      ref,
    })
    return ''
  }).replace(/[ \t]{2,}/g, ' ').trim()

  return { body: files.length ? body : text, files }
}
