import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

interface ProbeRow {
  id: string
  hasHistory: boolean
  hasConversation: boolean
  summary: string
  conversationSummary: string
  conversationExcerpt: string
  cwd: string
}

const jsProbe = resolve('engine/ServerSync.Core/Terminal/session-list.js')
const pyProbe = resolve('engine/ServerSync.Core/Terminal/session-list.py')

function findPython(): string | null {
  for (const bin of ['python', 'python3']) {
    try {
      execFileSync(bin, ['-c', 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)'], { stdio: 'ignore' })
      return bin
    } catch {
      // try next candidate
    }
  }
  return null
}

function writeJsonl(file: string, events: unknown[]) {
  writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8')
}

function runProbe(bin: string, flag: '-e' | '-c', script: string, configDir: string): Map<string, ProbeRow> {
  const source = readFileSync(script, 'utf8').replace(/\r\n/g, '\n')
  const stdout = execFileSync(bin, [flag, source], {
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir, PYTHONIOENCODING: 'utf-8' },
    encoding: 'utf8',
  })
  const rows = new Map<string, ProbeRow>()
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parsed = JSON.parse(line) as ProbeRow
    rows.set(parsed.id, parsed)
  }
  return rows
}

function buildFixture() {
  const root = mkdtempSync(join(tmpdir(), 'claude-session-probe-'))
  const sessionsDir = join(root, 'sessions')
  const projectDir = join(root, 'projects', 'workspace')
  mkdirSync(sessionsDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })

  const ids = {
    registryOnly: '11111111-1111-4111-8111-111111111111',
    indexOnly: '22222222-2222-4222-8222-222222222222',
    shellEmpty: '33333333-3333-4333-8333-333333333333',
    realChat: '44444444-4444-4444-8444-444444444444',
    shortChat: '55555555-5555-4555-8555-555555555555',
    imageOnly: '66666666-6666-4666-8666-666666666666',
    slashWithReply: '77777777-7777-4777-8777-777777777777',
    pastedPrompt: '88888888-8888-4888-8888-888888888888',
  }

  writeFileSync(
    join(sessionsDir, '1001.json'),
    JSON.stringify({ sessionId: ids.registryOnly, cwd: '/opt/claude-code/workspace', updatedAt: Date.now() }),
  )

  writeFileSync(
    join(projectDir, 'sessions-index.json'),
    JSON.stringify({
      entries: [
        { sessionId: ids.indexOnly, projectPath: '/opt/claude-code/workspace', modified: '2026-12-01T00:00:00Z', messageCount: 0 },
      ],
    }),
  )

  writeJsonl(join(projectDir, `${ids.shellEmpty}.jsonl`), [
    { type: 'file-history-snapshot', sessionId: ids.shellEmpty, cwd: '/opt/claude-code/workspace' },
    { type: 'system', sessionId: ids.shellEmpty, subtype: 'init', cwd: '/opt/claude-code/workspace' },
    { type: 'custom-title', sessionId: ids.shellEmpty, customTitle: '仅改名未聊天' },
    { type: 'user', sessionId: ids.shellEmpty, isMeta: true, message: { content: 'meta skill bootstrap' } },
    { type: 'user', sessionId: ids.shellEmpty, message: { content: '<command-name>/status</command-name>\n<command-message>status</command-message>' } },
    { type: 'user', sessionId: ids.shellEmpty, message: { content: '<local-command-stdout>Status ok</local-command-stdout>' } },
    { type: 'user', sessionId: ids.shellEmpty, message: { content: '/exit' } },
    { type: 'user', sessionId: ids.shellEmpty, message: { content: '[Request interrupted by user]' } },
    { type: 'assistant', sessionId: ids.shellEmpty, message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } },
    { type: 'assistant', sessionId: ids.shellEmpty, isApiErrorMessage: true, message: { model: 'claude-sonnet', content: [{ type: 'text', text: 'API error' }] } },
  ])

  writeJsonl(join(projectDir, `${ids.realChat}.jsonl`), [
    { type: 'user', sessionId: ids.realChat, cwd: '/opt/claude-code/workspace', message: { content: '帮我排查登录超时问题' } },
    { type: 'assistant', sessionId: ids.realChat, message: { model: 'claude-sonnet', content: [{ type: 'text', text: '我先检查认证中间件和超时配置。' }] } },
  ])

  writeJsonl(join(projectDir, `${ids.shortChat}.jsonl`), [
    { type: 'user', sessionId: ids.shortChat, cwd: '/opt/claude-code/workspace', message: { content: 'hi' } },
    { type: 'assistant', sessionId: ids.shortChat, message: { model: 'claude-sonnet', content: [{ type: 'text', text: '你好' }] } },
  ])

  writeJsonl(join(projectDir, `${ids.imageOnly}.jsonl`), [
    {
      type: 'user',
      sessionId: ids.imageOnly,
      cwd: '/opt/claude-code/workspace',
      message: { content: [{ type: 'image', source: { type: 'base64', data: 'abc' } }] },
    },
  ])

  writeJsonl(join(projectDir, `${ids.slashWithReply}.jsonl`), [
    { type: 'user', sessionId: ids.slashWithReply, cwd: '/opt/claude-code/workspace', message: { content: '/review' } },
    { type: 'assistant', sessionId: ids.slashWithReply, message: { model: 'claude-sonnet', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } },
  ])

  writeJsonl(join(projectDir, `${ids.pastedPrompt}.jsonl`), [
    { type: 'user', sessionId: ids.pastedPrompt, cwd: '/opt/claude-code/workspace', message: { content: '[Pasted text #1 +10 lines]' } },
  ])

  return { root, ids }
}

describe('远端会话探针 hasConversation 判定', () => {
  it('Node 与 Python 探针一致过滤无对话会话并保留所有真实对话形态', () => {
    const { root, ids } = buildFixture()
    try {
      const jsRows = runProbe(process.execPath, '-e', jsProbe, root)
      const pyBin = findPython()
      const probeRuns: Array<[string, Map<string, ProbeRow>]> = [['node', jsRows]]
      if (pyBin) probeRuns.push(['python', runProbe(pyBin, '-c', pyProbe, root)])

      for (const [label, rows] of probeRuns) {
        expect(rows.get(ids.registryOnly)?.hasConversation, `${label}: registryOnly`).toBe(false)
        expect(rows.get(ids.registryOnly)?.hasHistory, `${label}: registryOnly hasHistory`).toBe(false)
        expect(rows.get(ids.indexOnly)?.hasConversation, `${label}: indexOnly`).toBe(false)
        expect(rows.get(ids.shellEmpty)?.hasHistory, `${label}: shellEmpty hasHistory`).toBe(true)
        expect(rows.get(ids.shellEmpty)?.hasConversation, `${label}: shellEmpty`).toBe(false)

        expect(rows.get(ids.realChat)?.hasConversation, `${label}: realChat`).toBe(true)
        expect(rows.get(ids.realChat)?.conversationExcerpt, `${label}: realChat excerpt`).toContain('帮我排查登录超时问题')
        expect(rows.get(ids.shortChat)?.hasConversation, `${label}: shortChat`).toBe(true)
        expect(rows.get(ids.imageOnly)?.hasConversation, `${label}: imageOnly`).toBe(true)
        expect(rows.get(ids.slashWithReply)?.hasConversation, `${label}: slashWithReply`).toBe(true)
        expect(rows.get(ids.pastedPrompt)?.hasConversation, `${label}: pastedPrompt`).toBe(true)
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
