// Named Pipe IPC 服务器 — 让外部 CLI 与主进程通信
import { createServer, Server, Socket } from 'net'
import { BrowserWindow, app } from 'electron'
import { mlog } from './log'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { issueLaunchTicket } from './remoteAttach'

const PIPE_NAME = '\\\\.\\pipe\\ttmux'

export interface SocketRequest {
  id: number
  method: string
  params: any
}

export interface SocketResponse {
  id: number
  result?: any
  error?: { code: number; message: string }
}

let socketDirectory: string | undefined
export let workbenchPipe = 'ttmux-workbench-'+randomUUID()
let privateServer:Server|null=null
let server: Server | null = null
let nextRequestId = 1
const pendingRequests = new Map<number, (response: any) => void>()

export function startSocketServer(getMainWindow: () => BrowserWindow | null) {
  if (server || privateServer) return
  if (process.platform === 'darwin') {
    socketDirectory = mkdtempSync(join(tmpdir(), 'claude-remote-'))
    workbenchPipe = join(socketDirectory, 'workbench')
  }

  const accept=(socket:Socket)=>{
    mlog('Socket', 'Client connected')
    let buffer = ''

    socket.on('data', (data) => {
      buffer += data.toString('utf-8')
      // 按行分割（每条消息一行 JSON）
      let newlineIdx: number
      while ((newlineIdx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newlineIdx).trim()
        buffer = buffer.slice(newlineIdx + 1)
        if (!line) continue

        try {
          const req: SocketRequest = JSON.parse(line)
          handleRequest(req, socket, getMainWindow())
        } catch (e: any) {
          const errResp: SocketResponse = {
            id: 0,
            error: { code: -32700, message: `Parse error: ${e.message}` }
          }
          socket.write(JSON.stringify(errResp) + '\n')
        }
      }
    })

    socket.on('error', (err) => {
      console.error('[Socket] Error:', err.message)
    })

    socket.on('end', () => {
      mlog('Socket', 'Client disconnected')
    })
  }
  privateServer=createServer(accept)
  privateServer.on('error',err=>console.error('工作台会话通道出错',err.message))
  privateServer.listen(socketDirectory ? workbenchPipe : PIPE_NAME.replace(/ttmux$/,workbenchPipe))
  if (socketDirectory) return
  server=createServer(accept)
  server.listen(PIPE_NAME, () => {
    mlog('Socket', `Listening on ${PIPE_NAME}`)
  })

  server.on('error', (err) => {
    console.error('[Socket] Server error:', err.message)
  })
}

export function stopSocketServer() {
  privateServer?.close(() => { if (socketDirectory) { try { rmdirSync(socketDirectory) } catch {} } })
  privateServer=null
  if (server) {
    server.close()
    server = null
  }
}

function handleRequest(req: SocketRequest, socket: Socket, win: BrowserWindow | null) {
  const respond = (result?: any, error?: any) => {
    const resp: SocketResponse = { id: req.id }
    if (error) resp.error = error
    else resp.result = result
    socket.write(JSON.stringify(resp) + '\n')
  }

  switch (req.method) {
    case 'ping':
      respond('pong')
      break

    case 'list_workspaces':
      // 通过 IPC 询问渲染进程
      askRenderer(win, 'list_workspaces').then(r => forward(respond, r))
      break

    case 'new_workspace':
      askRenderer(win, 'new_workspace', req.params).then(r => forward(respond, r))
      break

    case 'split':
      askRenderer(win, 'split', req.params).then(r => forward(respond, r))
      break

    case 'send_keys':
      askRenderer(win, 'send_keys', req.params).then(r => forward(respond, r))
      break

    // ServerSync 请求新增：创建或复用工作区并在 shell 就绪后执行命令。
    // cmd 直接写入 PTY，不经按键模拟；就绪时机由渲染端监听 pty-ready 判断。
    case 'run_workspace':
      if (!req.params?.name) {
        respond(undefined, { code: -32602, message: 'params.name is required' })
        break
      }
      askRenderer(win, 'run_workspace', { ...req.params, ticket: issueLaunchTicket(req.params.cmd) }, 20000).then(r => forward(respond, r))
      break

    // ServerSync 请求新增：按名字切换工作区并置顶窗口
    case 'select_workspace':
      if (!req.params?.name) {
        respond(undefined, { code: -32602, message: 'params.name is required' })
        break
      }
      askRenderer(win, 'select_workspace', req.params).then(r => forward(respond, r))
      break

    case 'open_browser':
      askRenderer(win, 'open_browser', req.params).then(r => forward(respond, r))
      break

    case 'notify':
      // 直接触发通知
      if (win) {
        win.webContents.send('socket:notify', req.params)
      }
      respond('ok')
      break

    case 'capture':
      askRenderer(win, 'capture', req.params).then(r => forward(respond, r))
      break

    case 'info':
      respond({
        // T8：原用 process.env.npm_package_version —— 只在 npm 脚本环境下有值，
        // 打包后恒为 fallback '0.1.0'，导致 CLI 报告的版本永远是错的
        version: app.getVersion(),
        platform: process.platform,
        pid: process.pid,
        windowCount: BrowserWindow.getAllWindows().length,
      })
      break

    default:
      respond(undefined, { code: -32601, message: `Method not found: ${req.method}` })
  }
}

/**
 * 把渲染端的返回转成 JSON-RPC 响应。
 *
 * 渲染端约定：正常返回业务对象；失败时返回 `{ error: { code, message } }`。
 * askRenderer 自身的失败（窗口未就绪 / 超时）也用同一形状表达，
 * 这样调用方能区分「成功但无内容」和「调用失败」—— 改造前两者都是 null。
 */
function forward(respond: (result?: any, error?: any) => void, r: any) {
  if (r && typeof r === 'object' && r.error) {
    respond(undefined, r.error)
  } else {
    respond(r)
  }
}

function askRenderer(
  win: BrowserWindow | null,
  action: string,
  params?: any,
  timeoutMs = 5000,
): Promise<any> {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) {
      // 改造前这里 resolve(null)，调用方会当成"成功但没数据"
      resolve({ error: { code: -32001, message: 'renderer not ready' } })
      return
    }
    const id = nextRequestId++
    pendingRequests.set(id, resolve)
    try {
      win.webContents.send('socket:request', { id, action, params })
    } catch (e: any) {
      pendingRequests.delete(id)
      resolve({ error: { code: -32001, message: `send failed: ${e?.message || 'unknown'}` } })
      return
    }
    setTimeout(() => {
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id)
        resolve({ error: { code: -32098, message: `renderer timeout after ${timeoutMs}ms` } })
      }
    }, timeoutMs)
  })
}

export function handleRendererResponse(id: number, result: any) {
  const cb = pendingRequests.get(id)
  if (cb) {
    pendingRequests.delete(id)
    cb(result)
  }
}
