// 只过滤自动识别的值。显式 Markdown 链接和带目录的路径仍可指向同名文件。
export const implicitValue = (value: string) =>
  /^[+-]?(?:\d*\.)?\d+(?:x|倍|pt|px|pc|cm|mm|in|q|em|rem|ex|ch|lh|rlh|vw|vh|vmin|vmax|fr|[%％])?$/i.test(value) ||
  /^(?:v|版本)?\d+(?:\.\d+)+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/i.test(value) ||
  /^\d+(?:\.\d+)?(?:px)?[x×]\d+(?:\.\d+)?(?:px)?$/i.test(value)

export function remoteFileError(error: unknown) {
  const message = (error instanceof Error ? error.message : String(error))
    .replace(/^Error invoking remote method 'remote:[^']+': (?:Error: )?/, '')
  return message === 'TTMUX_PATH_MISSING' ? '文件不存在' : message
}
