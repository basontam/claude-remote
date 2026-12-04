/** 组合输入确认键交给浏览器，最终文本仍由 xterm 的 compositionend 发送。 */
export function trackTerminalComposition(textarea: HTMLTextAreaElement) {
  let composing = false
  const start = () => { composing = true }
  const end = () => { composing = false }
  textarea.addEventListener('compositionstart', start)
  textarea.addEventListener('compositionend', end)
  return {
    active: (event: KeyboardEvent) => composing || event.isComposing,
    dispose: () => {
      textarea.removeEventListener('compositionstart', start)
      textarea.removeEventListener('compositionend', end)
    },
  }
}
