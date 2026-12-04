// 仅识别单行路径的文本形状。是否存在、是否为普通文件，由用户选择上传后再检查。
export function windowsClipboardPath(text: string): string | undefined {
  if (/[\x00-\x1f\x7f]/u.test(text)) return
  let file = text.trim()
  if ((file.startsWith('"') || file.startsWith("'")) && file.endsWith(file[0])) {
    file = file.slice(1, -1)
  }
  const windows = file.replaceAll('/', '\\').replace(/^\\\\\?\\UNC\\/i, '\\\\')
  const root = windows.match(/^(?:[a-z]:\\|\\\\\?\\(?:[a-z]:|Volume\{[\da-f-]+\})\\)/i)
  let parts: string[]
  if (root) {
    parts = windows.slice(root[0].length).split(/\\+/)
  } else if (windows.startsWith('\\\\')) {
    parts = windows.slice(2).split(/\\+/)
    if (parts.length < 3 || parts[0] === '.' || parts[0] === '..') return
  } else return
  if (parts.some(part => !part || /[<>:"|?*]/u.test(part))) return
  const leaf = parts[parts.length - 1]
  if (leaf !== '.' && leaf !== '..') return file
}
