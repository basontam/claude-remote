import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { deflateSync } from 'node:zlib'
import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import relayManageSource from '../../resources/remote/relay-manage.py?raw'
import relaySource from '../../resources/remote/ttmux-relay.py?raw'
import { parseRemoteRelayStatus, type RemoteRelaySetRequest, type RemoteRelayStatus } from '../shared/remoteRelay'
import { loadConfig } from './config'
import { validQuotaHost } from './lifecycleQuota'
import { quote, sshArgs, sshExecutable } from './remoteAttach'

const normalizedRelaySource = (relaySource.replace(/\r\n/g, '\n').endsWith('\n')
  ? relaySource.replace(/\r\n/g, '\n')
  : relaySource.replace(/\r\n/g, '\n') + '\n')
const compressedManager = deflateSync(relayManageSource.replace(/\r\n/g, '\n')).toString('base64')
const managerSelfB64 = Buffer.from(relayManageSource.replace(/\r\n/g, '\n'), 'utf8').toString('base64')
const relaySha256 = createHash('sha256').update(normalizedRelaySource, 'utf8').digest('hex')
const bootstrap = 'import sys,base64,zlib;exec(zlib.decompress(base64.b64decode(sys.stdin.buffer.readline())))'

async function invokeRemoteRelay(host: string, op: 'status' | 'install' | 'uninstall'): Promise<RemoteRelayStatus> {
  const config = loadConfig().claudeConfigDirs?.[host] || '/opt/claude-code/home/.claude'
  const payload = JSON.stringify({
    op,
    config,
    relaySha256,
    _self: managerSelfB64,
    ...(op !== 'status' ? { relaySource: normalizedRelaySource } : {}),
  })
  try {
    const call = promisify(execFile)(
      sshExecutable,
      [...sshArgs(host, false), 'python3 -I -B -c ' + quote(bootstrap)],
      { timeout: 35000, maxBuffer: 65536, windowsHide: true },
    )
    call.child.stdin?.on('error', () => {}).end(compressedManager + '\n' + payload)
    const { stdout } = await call
    return parseRemoteRelayStatus(stdout, host)
  } catch {
    return {
      supported: false,
      installed: false,
      host,
      reason: '未能连接到远端主机或未收到有效回执，请检查 SSH 连接后重试',
    }
  }
}

export function registerRemoteRelay(check: (event: IpcMainInvokeEvent) => void) {
  const pending = new Map<string, { op: string; result: Promise<RemoteRelayStatus> }>()
  const run = (host: string, op: 'status' | 'install' | 'uninstall'): Promise<RemoteRelayStatus> => {
    const active = pending.get(host)
    if (active) {
      if (active.op === op) return active.result
      return Promise.resolve({
        supported: false,
        installed: false,
        host,
        reason: '当前主机正在处理另一项中继操作，请稍候重试',
      })
    }
    const result = invokeRemoteRelay(host, op).finally(() => pending.delete(host))
    pending.set(host, { op, result })
    return result
  }

  ipcMain.handle('relay:status', async (event, host: unknown): Promise<RemoteRelayStatus> => {
    check(event)
    if (!validQuotaHost(host)) throw new Error('请选择有效的 SSH 主机')
    return run(host, 'status')
  })

  ipcMain.handle('relay:set', async (event, request: RemoteRelaySetRequest): Promise<RemoteRelayStatus> => {
    check(event)
    if (!request || !validQuotaHost(request.host) || typeof request.enabled !== 'boolean') {
      throw new Error('无效的远端中继参数')
    }
    return run(request.host, request.enabled ? 'install' : 'uninstall')
  })
}
