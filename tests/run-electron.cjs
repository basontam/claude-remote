// Windows GUI 可执行文件必须由父进程等待退出；退出后才能清理 Chromium 锁定的缓存。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync, execFileSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const assert = require('node:assert/strict')
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ttmux-electron-test-'))
const remoteTest = process.argv[2] === 'remote-app-electron.cjs'
const localTest = process.argv[2] === 'local-app-electron.cjs'
const remoteId = randomUUID()
try {
  for (const phase of remoteTest || localTest ? ['start', 'restart'] : ['single']) {
  const result = spawnSync(require('electron'), [path.resolve(__dirname, process.argv[2])], {
    encoding: 'utf8', timeout: remoteTest || localTest ? 150000 : 30000, windowsHide: true,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, TTMUX_TEST_USER_DATA: temporary, TTMUX_TEST_PHASE: phase, TTMUX_TEST_SESSION: remoteId,
      TTMUX_TEST_LEGACY: process.argv.includes('--legacy') ? '1' : '0' },
  })
  process.stdout.write(result.stdout || '')
  if (result.status !== 0) process.stderr.write(result.stderr || String(result.error || '测试进程未正常退出'))
  process.exitCode = result.status ?? 1
  if (process.exitCode) break
  if (remoteTest || localTest || process.argv[2] === 'html-preview-electron.cjs') assert.ok(fs.existsSync(path.join(temporary, `verified-${phase}.json`)), '缺少本阶段验收记录')
  }
} finally {
  if (remoteTest) {
    try { execFileSync('ssh', ['-o', 'BatchMode=yes', 'ttmux-test.invalid', 'tmux kill-session -t ttmux-verify-' + remoteId], { windowsHide: true, timeout: 15000, stdio: 'ignore' }) } catch {}
  }
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}
