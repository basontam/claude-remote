import { describe, expect, it } from 'vitest'
import { parseRemoteRelayStatus } from '../src/shared/remoteRelay'

describe('parseRemoteRelayStatus', () => {
  it('parses valid container and host relay statuses', () => {
    const parsed = parseRemoteRelayStatus(JSON.stringify({
      supported: true,
      installed: true,
      outdated: false,
      mode: 'container',
      scope: '/opt/claude-code/home/.claude/settings.json',
      passthrough: 'on',
      tmuxNote: '已自动为 tmux 开启 allow-passthrough',
      reason: '',
    }), 'demo-host')
    expect(parsed).toEqual({
      supported: true,
      installed: true,
      outdated: false,
      host: 'demo-host',
      mode: 'container',
      scope: '/opt/claude-code/home/.claude/settings.json',
      passthrough: 'on',
      tmuxNote: '已自动为 tmux 开启 allow-passthrough',
      reason: '',
    })
  })

  it('rejects malformed payloads and ignores unknown mode/passthrough values', () => {
    expect(() => parseRemoteRelayStatus('not json', 'h')).toThrow()
    expect(() => parseRemoteRelayStatus(JSON.stringify({ supported: 'yes' }), 'h')).toThrow()
    const clean = parseRemoteRelayStatus(JSON.stringify({
      supported: false,
      installed: false,
      mode: 'weird',
      passthrough: 'maybe',
      reason: '离线',
    }), 'h')
    expect(clean).toEqual({
      supported: false,
      installed: false,
      host: 'h',
      reason: '离线',
    })
  })
})
