import { describe, it, expect } from 'vitest'
import { isAgentProcessRecord, isAgentPgrepLine, processToken, isRemoteLauncherRecord, isRemoteLauncherPgrepLine } from '../src/main/agentProcess'

describe('agent process detection', () => {
  it('matches claude/codex by image name and by shim path in the command line', () => {
    expect(isAgentProcessRecord({ Name: 'claude.exe', CommandLine: 'claude.exe' })).toBe(true)
    expect(isAgentProcessRecord({ Name: 'cmd.exe', CommandLine: 'cmd /c C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd resume' })).toBe(true)
    expect(isAgentProcessRecord({ Name: 'claude-internal.exe', CommandLine: '' })).toBe(true)
    expect(isAgentProcessRecord({ Name: 'powershell.exe', CommandLine: 'powershell -NoLogo' })).toBe(false)
  })

  it('never treats a remote launcher as a local agent', () => {
    expect(isAgentProcessRecord({ Name: 'ssh.exe', CommandLine: 'ssh -t myserver claude' })).toBe(false)
    expect(isAgentProcessRecord({ Name: 'ssh.exe', CommandLine: 'ssh claude' })).toBe(false)
    expect(isAgentProcessRecord({ Name: 'wsl.exe', CommandLine: 'wsl ssh box codex' })).toBe(false)
  })

  it('识别 npm 的 Claude 入口，但不认领任意 cli.js', () => {
    expect(isAgentProcessRecord({ Name: 'node.exe', CommandLine: 'node "C:\\Program Files\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js"' })).toBe(true)
    expect(isAgentProcessRecord({ Name: 'node.exe', CommandLine: 'node C:\\npm\\node_modules\\@example\\claude-code-internal\\dist\\claude-code-internal.js' })).toBe(true)
    expect(isAgentProcessRecord({ Name: 'node.exe', CommandLine: 'node C:\\project\\cli.js' })).toBe(false)
  })

  it('pgrep lines: excludes remote launchers, keeps direct agents', () => {
    expect(isAgentPgrepLine('4242 ssh -t myserver claude')).toBe(false)
    expect(isAgentPgrepLine('4243 claude --resume abc')).toBe(true)
    expect(isAgentPgrepLine('4244 codex')).toBe(true)
    expect(isAgentPgrepLine('')).toBe(false)
  })

  it('processToken strips path, extension and trailing punctuation', () => {
    expect(processToken('C:\\x\\claude.cmd;')).toBe('claude')
    expect(processToken('/usr/local/bin/codex')).toBe('codex')
  })

  it('recognises remote launcher processes themselves', () => {
    expect(isRemoteLauncherRecord({ Name: 'ssh.exe', CommandLine: 'ssh myserver' })).toBe(true)
    expect(isRemoteLauncherRecord({ Name: 'wsl.exe', CommandLine: 'wsl' })).toBe(true)
    expect(isRemoteLauncherRecord({ Name: 'powershell.exe', CommandLine: 'powershell' })).toBe(false)
    expect(isRemoteLauncherPgrepLine('4242 ssh -t myserver claude')).toBe(true)
    expect(isRemoteLauncherPgrepLine('4243 claude')).toBe(false)
    expect(isRemoteLauncherPgrepLine('')).toBe(false)
  })
})
