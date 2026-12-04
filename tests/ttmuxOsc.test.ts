import { describe, it, expect } from 'vitest'
import { decodeTtmuxOsc, TTMUX_OSC_CODE, TTMUX_OSC_PREFIX } from '@/utils/ttmuxOsc'

function b64(s: string): string {
  return Buffer.from(s, 'utf-8').toString('base64')
}

describe('decodeTtmuxOsc', () => {
  it('uses OSC 777', () => {
    expect(TTMUX_OSC_CODE).toBe(777)
  })

  it('exports the frame prefix used by TerminalPane to route OSC 777', () => {
    expect(TTMUX_OSC_PREFIX).toBe('ttmux;usage;')
  })

  it('decodes a well-formed frame body', () => {
    const json = '{"v":1,"kind":"stop","sid":"s","host":"h","cwd":"","ts":0}'
    expect(decodeTtmuxOsc('ttmux;usage;' + b64(json))).toBe(json)
  })

  it('round-trips UTF-8 content', () => {
    const json = '{"v":1,"kind":"pre_tool","sid":"s","host":"服务器","cwd":"","ts":0,"tool":"Bash"}'
    expect(decodeTtmuxOsc('ttmux;usage;' + b64(json))).toBe(json)
  })

  it('rejects wrong prefix, empty body, bad base64 and oversize', () => {
    expect(decodeTtmuxOsc('other;usage;' + b64('{}'))).toBeNull()
    expect(decodeTtmuxOsc('ttmux;usage;')).toBeNull()
    expect(decodeTtmuxOsc('ttmux;usage;@@@')).toBeNull()
    expect(decodeTtmuxOsc('ttmux;usage;' + 'A'.repeat(12000))).toBeNull()
  })
})
