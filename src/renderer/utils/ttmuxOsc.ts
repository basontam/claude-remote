// 远端用量带内回传 —— OSC 777 帧体解码
// 帧体格式：ttmux;usage;<base64(json)>；协议见 src/main/usageRelay.ts

// Claude Code 的 hook terminalSequence 白名单只放行 OSC 0/1/2/9/99/777，故复用 777
export const TTMUX_OSC_CODE = 777
export const TTMUX_OSC_PREFIX = 'ttmux;usage;'
const MAX_B64 = 11000   // 约等于主进程 8 KB JSON 上限的 base64 长度

export function decodeTtmuxOsc(data: string): string | null {
  if (typeof data !== 'string' || !data.startsWith(TTMUX_OSC_PREFIX)) return null
  const b64 = data.slice(TTMUX_OSC_PREFIX.length)
  if (b64.length === 0 || b64.length > MAX_B64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null
  try {
    const bin = atob(b64)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}
