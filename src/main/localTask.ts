import { readFileSync, statSync } from 'fs'
import {readdir} from 'node:fs/promises'
import { join } from 'path'
import { isAgentProcessRecord, isRemoteLauncherRecord, type ProcessRecord } from './agentProcess'

export interface LocalTask {
  sessionId: string
  cwd: string
  restoreCommand: string
}

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export async function hasLiveLocalRegistration(home:string) {
  const lists=await Promise.all(['.claude','.claude-internal'].map(dir=>readdir(join(home,dir,'sessions')).catch(()=>[])))
  return lists.some(names=>names.some(name=>{
    const match=/^([1-9]\d{0,9})\.json$/.exec(name)
    if(!match)return false
    // 信号 0 只查询 PID 是否存在；最终归属仍由进程树和登记文件共同验证。
    try{process.kill(Number(match[1]),0);return true}
    catch(error){return (error as NodeJS.ErrnoException).code==='EPERM'}
  }))
}

function explicitResumeId(commandLine: string): string | undefined {
  const args = (commandLine.match(/"(?:\\.|[^"\\])*"|[^\s"]+/g) || []).map(arg => arg.replace(/^"|"$/g, ''))
  for (let index = 0; index < args.length; index++) {
    const value = args[index] === '--resume' || args[index] === '-r' ? args[index + 1]
      : args[index].startsWith('--resume=') ? args[index].slice(9) : undefined
    if (value && SESSION_ID.test(value)) return value
  }
}

function hasTranscript(home: string, variant: string, cwd: string, sessionId: string): boolean {
  const encoded = cwd.replace(/^\\\\\?\\/, '').replace(/[^a-zA-Z0-9]/g, '-')
  try {
    const info = statSync(join(home, '.' + variant, 'projects', encoded, sessionId + '.jsonl'))
    return info.isFile() && info.size > 0
  } catch { return false }
}

/** 只查询此 PTY 子进程的登记文件，不按目录猜测“最近一个会话”。 */
export function findOwnedLocalTask(rootPid: number, processes: ProcessRecord[], home: string): LocalTask | null {
  const queue = [rootPid]
  const visited = new Set<number>()
  const matches = new Map<string, LocalTask>()
  while (queue.length) {
    const parent = queue.shift()!
    if (visited.has(parent)) continue
    visited.add(parent)
    for (const process of processes.filter(row => row.ParentProcessId === parent)) {
      const pid = process.ProcessId
      if (!pid || isRemoteLauncherRecord(process)) continue
      queue.push(pid)
      if (!isAgentProcessRecord(process)) continue
      const rawStart = process.CreationDate || ''
      const serializedDate = rawStart.match(/\/Date\((\d+)/)
      const startedAt = serializedDate ? Number(serializedDate[1]) : Date.parse(rawStart)
      if (!Number.isFinite(startedAt)) continue
      for (const variant of ['claude', 'claude-internal']) {
        try {
          const record = JSON.parse(readFileSync(join(home, '.' + variant, 'sessions', pid + '.json'), 'utf8'))
          if (record.pid !== pid || typeof record.startedAt !== 'number' || record.startedAt < startedAt - 1000) continue
          if (typeof record.sessionId !== 'string' || !SESSION_ID.test(record.sessionId)) continue
          if (typeof record.cwd !== 'string' || !record.cwd) continue
          // 部分 Claude 版本恢复后仍登记启动时的新 ID；没有对话文件时不能覆盖正确入口。
          // /clear 等操作产生了新对话文件时，则以当前登记的新身份为准。
          let sessionId = record.sessionId
          if (!hasTranscript(home, variant, record.cwd, sessionId)) {
            sessionId = explicitResumeId(process.CommandLine || '')
            if (!sessionId || !hasTranscript(home, variant, record.cwd, sessionId)) continue
          }
          matches.set(variant + ':' + sessionId, { sessionId, cwd: record.cwd,
            restoreCommand: `${variant} --resume ${sessionId}` })
        } catch {
          // CLI 尚未登记或登记正在更新时保留已有任务信息，等下一轮查询。
        }
      }
    }
  }
  return matches.size === 1 ? [...matches.values()][0] : null
}
