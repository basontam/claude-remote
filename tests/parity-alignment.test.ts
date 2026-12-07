import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { sampleClaudeOrbitDots } from '../src/renderer/components/ClaudeOrbitSpinner'
import { ANTIGRAVITY_DOTS } from '../src/renderer/components/AntigravityWorkingSpinner'
import { rememberAndGetPriorTokens } from '../src/main/sessionControls'

describe('Claude 3-dot orbital spinner choreography', () => {
  it('renders 3 depth-sorted dots with seamless loop and asymmetric foreground/background sizes', () => {
    const start = sampleClaudeOrbitDots(0, 20)
    const end = sampleClaudeOrbitDots(1, 20)
    expect(start).toHaveLength(3)
    expect(end).toHaveLength(3)
    for (let i = 0; i < 3; i++) {
      expect(Math.abs(start[i].cx - end[i].cx)).toBeLessThan(1e-6)
      expect(Math.abs(start[i].cy - end[i].cy)).toBeLessThan(1e-6)
      expect(Math.abs(start[i].r - end[i].r)).toBeLessThan(1e-6)
    }
    const mid = sampleClaudeOrbitDots(0.28, 20)
    const radii = mid.map(d => d.r)
    expect(Math.max(...radii)).toBeGreaterThan(Math.min(...radii) * 1.25)
    for (const d of mid) {
      expect(d.opacity).toBeGreaterThanOrEqual(0.7)
      expect(d.opacity).toBeLessThanOrEqual(1.01)
    }
  })

  it('defines 4 symmetric Antigravity spinning dots with trailing opacity cadence', () => {
    expect(ANTIGRAVITY_DOTS).toHaveLength(4)
    for (let i = 0; i < 4; i++) {
      const dx = ANTIGRAVITY_DOTS[i].cx - 8
      const dy = ANTIGRAVITY_DOTS[i].cy - 8
      expect(Math.hypot(dx, dy)).toBeCloseTo(4.8, 3)
      if (i > 0) expect(ANTIGRAVITY_DOTS[i].opacity).toBeLessThan(ANTIGRAVITY_DOTS[i - 1].opacity)
    }
  })
})

describe('Mac priorTokens & control parity guards', () => {
  it('tracks prior attach tokens per host+sid excluding the current token', () => {
    const host = 'test-host-parity'
    const sid = '11111111-2222-4333-8444-555555555555'
    const tok1 = 'aaaaaaaaaaaaaaaa-1111'
    const tok2 = 'bbbbbbbbbbbbbbbb-2222'
    const tok3 = 'cccccccccccccccc-3333'
    expect(rememberAndGetPriorTokens(host, sid, tok1)).toEqual([])
    expect(rememberAndGetPriorTokens(host, sid, tok2)).toEqual([tok1])
    expect(rememberAndGetPriorTokens(host, sid, tok3)).toEqual([tok2, tok1])
    expect(rememberAndGetPriorTokens(host, sid, tok3)).toEqual([tok2, tok1])
  })

  it('guards idle main session against stale non-approval hooks and retries transient uncertain in remoteAttach', () => {
    const sc = readFileSync(resolve('src/main/sessionControls.ts'), 'utf8')
    expect(sc).toContain("hook.kind === 'approval' || !(view.phase === 'menu' || (view.phase === 'idle' && view.nativeInput === 'idle'))")
    expect(sc).toContain('priorTokens: priors')
    const ra = readFileSync(resolve('src/main/remoteAttach.ts'), 'utf8')
    expect(ra).toContain('inspectSession')
    expect(ra).toContain('report.instances[0].canonical === true')
    const cp = readFileSync(resolve('src/renderer/components/ConversationPane.tsx'), 'utf8')
    const app = readFileSync(resolve('src/renderer/App.tsx'), 'utf8')
    expect(cp).toContain("new CustomEvent('ttmux:pane-activity'")
    expect(app).toContain("window.addEventListener('ttmux:pane-activity'")
  })
})

describe('conversation.py fastForward jump for large cross-client backlog', () => {
  it('jumps straight to tail turns when fastForward=true and backlog exceeds 4MB', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'conv-ff-')))
    try {
      const sid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
      const projDir = join(root, 'projects', 'demo')
      mkdirSync(projDir, { recursive: true })
      const file = join(projDir, `${sid}.jsonl`)
      const firstRow = JSON.stringify({
        type: 'user',
        uuid: 'u0',
        sessionId: sid,
        timestamp: '2026-12-06T00:00:00Z',
        cwd: '/workspace/demo',
        message: { role: 'user', content: 'first prompt' },
      }) + '\n'
      const middleTurns: string[] = []
      for (let i = 1; i <= 24; i++) {
        middleTurns.push(
          JSON.stringify({
            type: 'user',
            uuid: `u-mid-${i}`,
            sessionId: sid,
            timestamp: '2026-12-06T00:10:00Z',
            cwd: '/workspace/demo',
            message: { role: 'user', content: `middle prompt ${i}` },
          }) + '\n',
        )
        middleTurns.push(
          JSON.stringify({
            type: 'assistant',
            uuid: `a-mid-${i}`,
            sessionId: sid,
            timestamp: '2026-12-06T00:10:05Z',
            cwd: '/workspace/demo',
            message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(200000) }] },
          }) + '\n',
        )
      }
      const prevUser = JSON.stringify({
        type: 'user',
        uuid: 'u-prev',
        sessionId: sid,
        timestamp: '2026-12-06T00:55:00Z',
        cwd: '/workspace/demo',
        message: { role: 'user', content: 'penultimate prompt' },
      }) + '\n'
      const prevAssistant = JSON.stringify({
        type: 'assistant',
        uuid: 'a-prev',
        sessionId: sid,
        timestamp: '2026-12-06T00:55:05Z',
        cwd: '/workspace/demo',
        message: { role: 'assistant', content: [{ type: 'text', text: 'penultimate answer' }] },
      }) + '\n'
      const lastUser = JSON.stringify({
        type: 'user',
        uuid: 'u-last',
        sessionId: sid,
        timestamp: '2026-12-06T01:00:00Z',
        cwd: '/workspace/demo',
        message: { role: 'user', content: 'latest cross-client prompt' },
      }) + '\n'
      const lastAssistant = JSON.stringify({
        type: 'assistant',
        uuid: 'a-last',
        sessionId: sid,
        timestamp: '2026-12-06T01:00:05Z',
        cwd: '/workspace/demo',
        message: { role: 'assistant', content: [{ type: 'text', text: 'latest cross-client answer' }] },
      }) + '\n'
      writeFileSync(file, firstRow + middleTurns.join('') + prevUser + prevAssistant + lastUser + lastAssistant, 'utf8')

      const script = resolve('resources/remote/conversation.py')
      const py = process.platform === 'win32' ? 'python' : 'python3'
      const probe0 = JSON.parse(
        execFileSync(py, ['-I', '-B', script, Buffer.from(JSON.stringify({
          sid, config: root, root: '/workspace/demo', identity: '', offset: 0, recent: false,
        })).toString('base64')], { encoding: 'utf8' }),
      )
      const identity = probe0.identity
      const staleOffset = Buffer.byteLength(firstRow, 'utf8')

      const jumped = JSON.parse(
        execFileSync(py, ['-I', '-B', script, Buffer.from(JSON.stringify({
          sid, config: root, root: '/workspace/demo', identity, offset: staleOffset,
          recent: true, recentTurns: 2, turnBoundary: true, fastForward: true, skipSnapshots: true,
        })).toString('base64')], { encoding: 'utf8' }),
      )
      expect(jumped.reset).toBe(true)
      expect(jumped.more).toBe(false)
      expect(jumped.before).toBeGreaterThan(staleOffset)
      expect(jumped.events.some((e: { text?: string }) => e.text === 'latest cross-client prompt')).toBe(true)
      expect(jumped.events.some((e: { text?: string }) => e.text === 'latest cross-client answer')).toBe(true)
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })
})
