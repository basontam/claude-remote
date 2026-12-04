import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, unlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { findOwnedLocalTask, hasLiveLocalRegistration } from '../src/main/localTask'
import type { ProcessRecord } from '../src/main/agentProcess'

const dirs: string[] = []
it('没有本地活动登记时跳过进程扫描，保留另一种配置目录里的活动 PID',async()=>{
  const home=mkdtempSync(join(tmpdir(),'ttmux-registration-'))
  dirs.push(home)
  expect(await hasLiveLocalRegistration(home)).toBe(false)
  const dir=join(home,'.claude-internal','sessions')
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,'latest.json'),'{}')
  expect(await hasLiveLocalRegistration(home)).toBe(false)
  writeFileSync(join(dir,process.pid+'.json'),'{}')
  expect(await hasLiveLocalRegistration(home)).toBe(true)
})
const sid = '12345678-1234-1234-1234-123456789abc'
const startedAt = 1788800000000
function fixture(variant = 'claude', overrides = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ttmux-local-task-'))
  dirs.push(home)
  const dir = join(home, '.' + variant, 'sessions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '20.json'), JSON.stringify({ pid: 20, sessionId: sid,
    cwd: 'D:\\project', startedAt, ...overrides }))
  const projects = join(home, '.' + variant, 'projects', 'D--project')
  mkdirSync(projects, { recursive: true })
  writeFileSync(join(projects, sid + '.jsonl'), JSON.stringify({ type: 'user', sessionId: sid }))
  return home
}
const agent = (overrides: Partial<ProcessRecord> = {}): ProcessRecord => ({
  ProcessId: 20, ParentProcessId: 10, Name: 'claude.exe',
  CreationDate: new Date(startedAt).toISOString(), ...overrides,
})
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

describe('本地任务进程归属', () => {
  it.each(['claude', 'claude-internal'])('读取 %s 的精确 PID 登记', variant => {
    expect(findOwnedLocalTask(10, [agent()], fixture(variant))).toEqual({
      sessionId: sid, cwd: 'D:\\project', restoreCommand: `${variant} --resume ${sid}`,
    })
  })

  it('兼容 Windows PowerShell 的进程时间序列化', () => {
    expect(findOwnedLocalTask(10, [agent({ CreationDate: `/Date(${startedAt})/` })], fixture())).not.toBeNull()
  })

  it('拒绝旧登记文件对应的已复用 PID', () => {
    const home = fixture('claude', { startedAt: startedAt - 60000 })
    expect(findOwnedLocalTask(10, [agent()], home)).toBeNull()
    expect(findOwnedLocalTask(10, [agent({ Name: 'svchost.exe' })], home)).toBeNull()
  })

  it('不选择其他终端或 SSH 子树的会话', () => {
    const home = fixture()
    expect(findOwnedLocalTask(99, [agent()], home)).toBeNull()
    expect(findOwnedLocalTask(1, [{ ProcessId: 10, ParentProcessId: 1, Name: 'ssh.exe' }, agent()], home)).toBeNull()
  })

  it('允许中间 shell，拒绝缺失创建时间或错误登记字段', () => {
    expect(findOwnedLocalTask(1, [{ ProcessId: 10, ParentProcessId: 1, Name: 'cmd.exe' }, agent()], fixture())).not.toBeNull()
    expect(findOwnedLocalTask(10, [agent({ CreationDate: undefined })], fixture())).toBeNull()
    expect(findOwnedLocalTask(10, [agent()], fixture('claude', { pid: 21 }))).toBeNull()
    expect(findOwnedLocalTask(10, [agent()], fixture('claude', { sessionId: 'bad;command' }))).toBeNull()
  })

  it('多个不同身份同时登记时不猜测', () => {
    const home = fixture()
    const dir = join(home, '.claude-internal', 'sessions')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '20.json'), JSON.stringify({ pid: 20, startedAt,
      cwd: 'D:\\project', sessionId: '87654321-1234-1234-1234-123456789abc' }))
    const project = join(home, '.claude-internal', 'projects', 'D--project')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, '87654321-1234-1234-1234-123456789abc.jsonl'), '{}')
    expect(findOwnedLocalTask(10, [agent()], home)).toBeNull()
  })

  it('恢复后登记了无对话的新 ID 时保留实际恢复的旧 ID', () => {
    const home = fixture('claude', { sessionId: '87654321-1234-1234-1234-123456789abc' })
    for (const flag of [`--resume ${sid}`, `-r "${sid}"`, `--resume=${sid}`]) {
      expect(findOwnedLocalTask(10, [agent({ CommandLine: `"C:\\Program Files\\claude.exe" ${flag}` })], home)?.sessionId).toBe(sid)
    }
    expect(findOwnedLocalTask(10, [agent({ CommandLine: `claude.exe "解释 --resume ${sid}"` })], home)).toBeNull()
  })

  it('当前登记已有真实对话时优先于旧的启动参数', () => {
    expect(findOwnedLocalTask(10, [agent({ CommandLine: 'claude.exe --resume 87654321-1234-1234-1234-123456789abc' })], fixture())?.sessionId).toBe(sid)
  })

  it('未产生对话或只有空文件时不保存无法恢复的身份', () => {
    const home = fixture()
    const file = join(home, '.claude', 'projects', 'D--project', sid + '.jsonl')
    writeFileSync(file, '')
    expect(findOwnedLocalTask(10, [agent()], home)).toBeNull()
    unlinkSync(file)
    expect(findOwnedLocalTask(10, [agent()], home)).toBeNull()
  })
})
