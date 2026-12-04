// 只过滤自动识别的值。显式 Markdown 链接和带目录的路径仍可指向同名文件。
export const implicitValue = (value: string) =>
  /^[+-]?(?:\d*\.)?\d+(?:x|倍|pt|px|pc|cm|mm|in|q|em|rem|ex|ch|lh|rlh|vw|vh|vmin|vmax|fr|[%％])?$/i.test(value) ||
  /^(?:v|版本)?\d+(?:\.\d+)+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/i.test(value) ||
  /^\d+(?:\.\d+)?(?:px)?[x×]\d+(?:\.\d+)?(?:px)?$/i.test(value) ||
  // 过滤纯数字分数/日期（1/2、3/4、2026/12/05）、数学上下标/修饰字母/希腊字母（1/pˢ、α/β）及常见短比例词（s/2、a/b、n/a）。
  /^\d+(?:\/\d+)+$/.test(value) ||
  /[\u00b2\u00b3\u00b9\u02b0-\u02ff\u1d2c-\u1d6a\u2070-\u209f\u0391-\u03c9\u2200-\u22ff]/.test(value) ||
  /^(?:[a-z0-9]{1,2}\/[a-z0-9]{1,2}|true\/false|yes\/no|on\/off|n\/a)$/i.test(value)

// 过滤含空白和参数的行内命令（如 `./build.sh v2`、`python3 run.py --all`），同时保留带空格的真实文件名（如 `年度 报告.docx`）。
export const isCommandWithArgs = (value: string) => {
  const trimmed = value.trim()
  if (!/\s/.test(trimmed)) return false
  if (/[|;&><`$]|\s--?[a-z0-9]/i.test(trimmed)) return true
  return !/\.[a-z0-9]{1,10}(?:(?::|#L)\d+(?::\d+)?)?$/i.test(trimmed)
}

export function remoteFileError(error: unknown) {
  const message = (error instanceof Error ? error.message : String(error))
    .replace(/^Error invoking remote method 'remote:[^']+': (?:Error: )?/, '')
  return message === 'TTMUX_PATH_MISSING' ? '文件不存在' : message
}
