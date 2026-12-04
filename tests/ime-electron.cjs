// 在真实 Electron 渲染进程中复现输入法确认事件，不连接用户的 PTY。
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const xtermPath = require.resolve('@xterm/xterm')
const fs = require('node:fs')
const ts = require('typescript')
if (!process.env.TTMUX_TEST_USER_DATA) throw new Error('请通过 tests/run-electron.cjs 运行，隔离用户数据')
app.setPath('userData', process.env.TTMUX_TEST_USER_DATA)
const helper = ts.transpileModule(fs.readFileSync(require('node:path').join(__dirname, '../src/renderer/utils/terminalComposition.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } })
  await win.loadURL('data:text/html,<div id="terminal" style="width:800px;height:500px"></div>')
  const result = await win.webContents.executeJavaScript(`(async () => {
    const { Terminal } = require(${JSON.stringify(xtermPath)})
    const term = new Terminal()
    term.open(document.getElementById('terminal'))
    const output = []
    term.onData(data => output.push(data))
    const ta = term.textarea
    const exports = {}
    new Function('exports', ${JSON.stringify(helper)})(exports)
    const composition = exports.trackTerminalComposition(ta)
    term.attachCustomKeyEventHandler(event => !composition.active(event))
    const results = []
    for (const scenario of [
      { key: 'Enter', keyCode: 13, isComposing: true, committed: 'nihao' },
      { key: 'Enter', keyCode: 229, isComposing: true, committed: 'nihao' },
      { key: 'Enter', keyCode: 13, isComposing: false, committed: 'nihao' },
      { key: ' ', keyCode: 32, isComposing: true, committed: '你好' },
      { key: 'Escape', keyCode: 27, isComposing: true, committed: '' },
    ]) {
      output.length = 0
      ta.value = ''
      ta.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      ta.value = 'nihao'
      ta.dispatchEvent(new CompositionEvent('compositionupdate', { data: 'nihao', bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 10))
      const key = new KeyboardEvent('keydown', { ...scenario, bubbles: true, cancelable: true })
      ta.dispatchEvent(key)
      const beforeEnd = { output: [...output], prevented: key.defaultPrevented }
      ta.value = scenario.committed
      ta.dispatchEvent(new CompositionEvent('compositionend', { data: scenario.committed, bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 10))
      results.push({ scenario, beforeEnd, output: [...output] })
    }
    output.length = 0
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true, cancelable: true }))
    const normalEnter = [...output]
    composition.dispose()
    term.dispose()
    return { results, normalEnter }
  })()`)
  console.log(JSON.stringify(result))
  for (const row of result.results) {
    assert.equal(row.beforeEnd.prevented, false, '组合输入时不应取消输入法默认行为')
    assert.deepEqual(row.beforeEnd.output, [], '确认候选前不提前发送任何字符')
    assert.deepEqual(row.output, row.scenario.committed ? [row.scenario.committed] : [], '只发送一次最终文字，取消时不发送文字')
  }
  assert.deepEqual(result.normalEnter, ['\r'], '非组合输入时回车正常执行命令')
  app.exit(0)
}).catch(error => { console.error(error); app.exit(1) })
