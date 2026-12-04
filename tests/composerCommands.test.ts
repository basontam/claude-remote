import { describe, expect, it } from 'vitest'
import {
  buildSlashCatalog,
  classifySubmittedSlash,
  composeSubmissionWithSkills,
  extractCommandReceiptFromLines,
  filterSkills,
  filterSlashCommands,
  sanitizeRemoteCommandCatalog,
  type RemoteCommandCatalog,
} from '../src/shared/composerCommands'
import { detectCompletionQuery } from '../src/renderer/components/ComposerCompletion'

const SAMPLE_REMOTE: RemoteCommandCatalog = {
  skills: [
    {
      name: 'ppt-master',
      command: '/ppt-master',
      description: 'Generate structured SVG slide decks',
      source: 'user',
    },
    {
      name: 'superpowers:brainstorming',
      command: '/superpowers:brainstorming',
      description: 'Explore requirements and design before coding',
      source: 'plugin',
      plugin: 'superpowers',
    },
    {
      name: 'pdf',
      command: '/pdf',
      description: 'Extract and edit PDF documents',
      source: 'synced',
    },
  ],
  commands: [
    {
      name: 'deploy:staging',
      command: '/deploy:staging',
      description: 'Deploy current branch to staging',
      source: 'project',
    },
  ],
}

describe('detectCompletionQuery', () => {
  it('triggers slash completion at 0+ chars and stops after first space', () => {
    expect(detectCompletionQuery('/')).toEqual({ mode: 'slash', query: '', start: 0 })
    expect(detectCompletionQuery('/Mod')).toEqual({ mode: 'slash', query: 'mod', start: 0 })
    expect(detectCompletionQuery('/btw ')).toBeNull()
    expect(detectCompletionQuery('hello\n/cost')).toBeNull()
  })

  it('triggers @ completion at 0+ chars, supports mid-sentence and after slash args, and ignores emails', () => {
    expect(detectCompletionQuery('@')).toEqual({ mode: 'at', query: '', start: 0 })
    expect(detectCompletionQuery('帮我用 @ppt')).toEqual({ mode: 'at', query: 'ppt', start: 4 })
    expect(detectCompletionQuery('/btw @src/app')).toEqual({ mode: 'at', query: 'src/app', start: 5 })
    expect(detectCompletionQuery('第一行\n@pdf')).toEqual({ mode: 'at', query: 'pdf', start: 4 })
    expect(detectCompletionQuery('contact user@example.com')).toBeNull()
  })
})

describe('composerCommands catalog & classification', () => {
  it('sanitizes remote command catalog and rejects invalid names', () => {
    const clean = sanitizeRemoteCommandCatalog({
      skills: [
        { name: 'ppt-master', description: 'Make PPT', source: 'user' },
        { name: '../evil', description: 'bad', source: 'user' },
        { name: 'bad name', description: 'bad', source: 'user' },
      ],
      commands: [
        { name: 'ops:check', description: 'Check cluster', source: 'project' },
      ],
    })
    expect(clean.skills).toHaveLength(1)
    expect(clean.skills[0]).toMatchObject({ name: 'ppt-master', command: '/ppt-master', source: 'user' })
    expect(clean.commands).toHaveLength(1)
    expect(clean.commands[0]).toMatchObject({ name: 'ops:check', command: '/ops:check', source: 'project' })
  })

  it('merges remote skills and commands into slash catalog and filters by short plugin skill name', () => {
    const catalog = buildSlashCatalog(SAMPLE_REMOTE)
    expect(catalog.some(c => c.command === '/ppt-master' && c.category === 'skill')).toBe(true)
    expect(catalog.some(c => c.command === '/deploy:staging' && c.category === 'custom')).toBe(true)
    expect(catalog.some(c => c.command === '/config' && c.behavior === 'terminal')).toBe(true)

    const matchedSkills = filterSkills(SAMPLE_REMOTE.skills, 'brain')
    expect(matchedSkills[0]?.name).toBe('superpowers:brainstorming')

    const matchedSlash = filterSlashCommands(catalog, 'brain')
    expect(matchedSlash[0]?.command).toBe('/superpowers:brainstorming')
  })

  it('preserves built-in confirmation and receipts when remote entries share their names', () => {
    const remote = sanitizeRemoteCommandCatalog({
      skills: [{ name: 'EXIT' }, { name: 'status' }],
      commands: [{ name: 'quit' }, { name: 'RESUME' }],
    })
    const catalog = buildSlashCatalog(remote)
    for (const command of ['/exit', '/quit', '/resume']) {
      expect(catalog.filter(entry => entry.command.toLowerCase() === command)).toHaveLength(1)
      expect(classifySubmittedSlash(command, remote)).toMatchObject({ behavior: 'guarded' })
    }
    expect(classifySubmittedSlash('/status', remote)).toMatchObject({ behavior: 'receipt' })
  })

  it('classifies A/B/C/D/Guarded slash commands accurately and ignores file paths', () => {
    expect(classifySubmittedSlash('/model', SAMPLE_REMOTE)).toMatchObject({ behavior: 'control', controlTarget: 'model' })
    expect(classifySubmittedSlash('/model sonnet', SAMPLE_REMOTE)).toMatchObject({ behavior: 'exec', command: '/model', args: 'sonnet' })
    expect(classifySubmittedSlash('/effort', SAMPLE_REMOTE)).toMatchObject({ behavior: 'control', controlTarget: 'effort' })
    expect(classifySubmittedSlash('/effort max', SAMPLE_REMOTE)).toMatchObject({ behavior: 'exec', command: '/effort', args: 'max' })
    expect(classifySubmittedSlash('/plan', SAMPLE_REMOTE)).toMatchObject({ behavior: 'control', controlTarget: 'plan' })

    expect(classifySubmittedSlash('/cost', SAMPLE_REMOTE)?.behavior).toBe('receipt')
    expect(classifySubmittedSlash('/context', SAMPLE_REMOTE)?.behavior).toBe('receipt')
    expect(classifySubmittedSlash('/status', SAMPLE_REMOTE)?.behavior).toBe('receipt')

    expect(classifySubmittedSlash('/config', SAMPLE_REMOTE)?.behavior).toBe('terminal')
    expect(classifySubmittedSlash('/mcp', SAMPLE_REMOTE)?.behavior).toBe('terminal')
    expect(classifySubmittedSlash('/hooks', SAMPLE_REMOTE)?.behavior).toBe('terminal')

    const guarded = classifySubmittedSlash('/exit', SAMPLE_REMOTE)
    expect(guarded?.behavior).toBe('guarded')
    expect(guarded?.guardMessage).toContain('/exit')

    expect(classifySubmittedSlash('/ppt-master 生成5页架构PPT', SAMPLE_REMOTE)).toMatchObject({
      behavior: 'exec',
      command: '/ppt-master',
      args: '生成5页架构PPT',
    })

    // 根路径文件名和普通路径不应被误判为斜杠命令
    expect(classifySubmittedSlash('/workspace/src/app.ts 这个文件怎么改？', SAMPLE_REMOTE)).toBeNull()
    expect(classifySubmittedSlash('/README.md 帮我总结一下', SAMPLE_REMOTE)).toBeNull()
    expect(classifySubmittedSlash('普通对话消息', SAMPLE_REMOTE)).toBeNull()
  })

  it('composes skill chip submissions cleanly for 0, 1, and multiple skills', () => {
    expect(composeSubmissionWithSkills([], '  你好  ')).toBe('你好')
    expect(composeSubmissionWithSkills([SAMPLE_REMOTE.skills[0]], '做一份产品介绍')).toBe('/ppt-master 做一份产品介绍')
    expect(composeSubmissionWithSkills([SAMPLE_REMOTE.skills[0]], '')).toBe('/ppt-master')
    expect(composeSubmissionWithSkills([SAMPLE_REMOTE.skills[0], SAMPLE_REMOTE.skills[2]], '整理成文档')).toBe(
      '请依次调用以下技能完成任务：/ppt-master、/pdf\n\n整理成文档',
    )
    expect(composeSubmissionWithSkills([SAMPLE_REMOTE.skills[0]], '/review src')).toContain('/ppt-master')
  })
})

describe('extractCommandReceiptFromLines', () => {
  it('extracts aligned /cost output while stripping noise and ignoring transient input box echo', () => {
    const before = [
      '────────────────────────────────────────',
      '❯',
      '────────────────────────────────────────',
      '  opus-4-6 · ctx 12%',
    ]
    const transientInput = [
      '────────────────────────────────────────',
      '❯ /cost',
      '────────────────────────────────────────',
      '  opus-4-6 · ctx 12%',
    ]
    expect(extractCommandReceiptFromLines(before, transientInput, '/cost')).toBeNull()

    const after = [
      '❯ /cost',
      '  ⎿  Total cost:            $0.42',
      '     Total duration (API):  14.2s',
      '     Total duration (wall): 2m 10s',
      '     Total code changes:    12 lines added, 3 lines removed',
      '     ✘ Auto-update failed · Try claude doctor',
      '     ◈ max · /effort',
      '────────────────────────────────────────',
      '❯',
      '────────────────────────────────────────',
    ]
    expect(extractCommandReceiptFromLines(before, after, '/cost')).toBe(
      [
        'Total cost:            $0.42',
        'Total duration (API):  14.2s',
        'Total duration (wall): 2m 10s',
        'Total code changes:    12 lines added, 3 lines removed',
      ].join('\n'),
    )
  })

  it('detects repeated /cost in fixed-height tmux viewport and ignores unrelated footer redraws', () => {
    const screen1 = [
      'earlier output',
      '❯ /cost',
      '  ⎿  Total cost: $0.10',
      '────────────────────────────────────────',
      '❯',
      '────────────────────────────────────────',
      '  opus-4-6 · ctx 10%',
    ]
    const footerOnlyChange = [
      ...screen1.slice(0, -1),
      '  opus-4-6 · ctx 11%',
    ]
    expect(extractCommandReceiptFromLines(screen1, footerOnlyChange, '/cost')).toBeNull()
    const scrolled = [...screen1.slice(1), 'unrelated output']
    expect(extractCommandReceiptFromLines(screen1, scrolled, '/cost')).toBeNull()

    const screen2Updated = [
      'newer output',
      '❯ /cost',
      '  ⎿  Total cost: $0.25',
      '────────────────────────────────────────',
      '❯',
      '────────────────────────────────────────',
      '  opus-4-6 · ctx 15%',
    ]
    expect(extractCommandReceiptFromLines(screen1, screen2Updated, '/cost')).toBe('Total cost: $0.25')
  })
})
