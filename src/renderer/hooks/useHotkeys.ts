import { useEffect } from 'react'

type HotkeyMap = Record<string, () => void>

export function remoteSessionDialogOpen() {
  return !!document.querySelector('dialog.remote-session-popover[open]')
}

export function useHotkeys(bindings: HotkeyMap) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (remoteSessionDialogOpen() || e.isComposing || e.keyCode === 229 || (e.target instanceof Element && e.target.closest('[data-native-cli=true] .xterm'))) return
      const parts: string[] = []
      if (e.ctrlKey) parts.push('ctrl')
      if (e.shiftKey) parts.push('shift')
      if (e.altKey) parts.push('alt')

      let key = e.key.toLowerCase()
      if (key === ' ') key = 'space'
      if (key.length === 1) parts.push(key)
      else parts.push(key)

      const combo = parts.join('+')

      if (bindings[combo]) {
        e.preventDefault()
        bindings[combo]()
      }
    }

    window.addEventListener('keydown', handler, true)  // capture 模式
    return () => window.removeEventListener('keydown', handler, true)
  }, [bindings])
}
