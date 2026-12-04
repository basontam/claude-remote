// 使用正式 preload 和真实 IPC 验证退出保存，不接触用户的会话文件或 PTY。
const { app, BrowserWindow, ipcMain } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')
const root = path.resolve(__dirname, '..')
const temporary = process.env.TTMUX_TEST_USER_DATA
if (!temporary) throw new Error('请通过 tests/run-electron.cjs 运行，隔离用户数据')
app.setPath('userData', temporary)
app.disableHardwareAcceleration()

function loadSource(relative) {
  const filename = path.join(root, relative)
  const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const mod = new Module(filename, module)
  mod.paths = module.paths
  mod._compile(compiled, filename)
  return mod.exports
}

app.whenReady().then(async () => {
  const { saveSession, loadSession, setupSessionBufferIPC, loadTerminalBuffer } = loadSource('src/main/session.ts')
  const { requestSessionFlush } = loadSource('src/main/sessionFlush.ts')
  ipcMain.handle('session:save', (_event, data) => {
    if (!saveSession(data)) throw new Error('会话保存失败')
  })
  setupSessionBufferIPC()
  const win = new BrowserWindow({ show: false, webPreferences: {
    preload: path.join(root, 'dist/preload/index.cjs'), contextIsolation: true, nodeIntegration: false,
  } })
  await win.loadURL('data:text/html,<h1>退出保存测试</h1>')
  await win.webContents.executeJavaScript(`
    window.ttmux.session.onFlush(async () => {
      await new Promise(resolve => setTimeout(resolve, 100))
      const saved = await window.ttmux.session.saveBuffer('test-0', '启动后立刻退出也保留的输出')
      if (!saved) throw new Error('缓冲保存失败')
      await window.ttmux.session.save({version: 2, workspaces: [{uuid:'test', name:'恢复任务',
        cwd:'D:/项目', splitLayout:{type:'leaf',paneId:1},
        panes:[{bufferKey:'test-0',restoreCommand:'ssh ttmux-test.invalid'}]}],activeWorkspaceIndex:0})
    }); true
  `)
  let completed = false
  const pending = requestSessionFlush(win.webContents).then(() => { completed = true })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(completed, false, '必须等待异步保存，不可提前退出')
  await pending
  assert.equal(loadTerminalBuffer('test-0'), '启动后立刻退出也保留的输出')
  assert.equal(loadSession().workspaces[0].panes[0].restoreCommand, 'ssh ttmux-test.invalid')
  const before = fs.readFileSync(path.join(temporary, 'sessions/session.json'), 'utf8')
  fs.mkdirSync(path.join(temporary, 'sessions/session.json.tmp'))
  await assert.rejects(requestSessionFlush(win.webContents), /会话保存失败/)
  assert.equal(fs.readFileSync(path.join(temporary, 'sessions/session.json'), 'utf8'), before)
  console.log('真实 Electron IPC：延迟确认、会话和缓冲落盘、失败反馈及旧文件保留均通过')
  win.destroy()
  app.exit(0)
}).catch(error => { console.error(error); app.exit(1) })
