/**
 * 流式 Markdown 围栏补全器：
 * 在预览阶段临时闭合未完成的代码块围栏（``` / ~~~）与尾行未闭合的行内反引号，
 * 避免流式输出时先显示裸文本再在落盘瞬间剧烈重排跳变。
 */
export function closeStreamingMarkdown(raw: string): string {
  if (!raw) return raw
  const lines = raw.split('\n')
  let fenceChar = ''
  let fenceLen = 0
  let closedOnLine = -1

  for (let idx = 0; idx < lines.length; idx++) {
    const trimmed = lines[idx].replace(/\r$/, '').trimStart()
    if (!fenceChar) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed)
      if (open) {
        const ch = open[1][0]
        const rest = trimmed.slice(open[1].length)
        // 反引号围栏的 info string 不能包含反引号（否则属于行内代码）
        if (ch !== '`' || !rest.includes('`')) {
          fenceChar = ch
          fenceLen = open[1].length
        }
      }
    } else {
      const close = new RegExp(`^${fenceChar}{${fenceLen},}[ \\t]*$`)
      if (close.test(trimmed)) {
        fenceChar = ''
        fenceLen = 0
        closedOnLine = idx
      }
    }
  }

  if (fenceChar) {
    const suffix = raw.endsWith('\n') ? '' : '\n'
    return raw + suffix + fenceChar.repeat(fenceLen)
  }
  if (closedOnLine === lines.length - 1) return raw

  // 非代码块状态下，检查最后一行的行内代码反引号是否成对闭合
  const lastLine = lines[lines.length - 1]
  let openTickLen = 0
  let i = 0
  while (i < lastLine.length) {
    if (lastLine[i] === '`') {
      let j = i
      while (j < lastLine.length && lastLine[j] === '`') j++
      const run = j - i
      if (openTickLen === 0) {
        openTickLen = run
      } else if (run === openTickLen) {
        openTickLen = 0
      }
      i = j
    } else {
      i++
    }
  }
  if (openTickLen > 0) {
    return raw + '`'.repeat(openTickLen)
  }
  return raw
}
