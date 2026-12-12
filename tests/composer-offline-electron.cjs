const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { setTimeout: sleep } = require('node:timers/promises')

const appRoot = path.resolve(__dirname, '..')
const title = '离线交互验收'
const host = 'composer-fixture.invalid'
const root = '/fixture/composer'
const id = 701
const identity = '123:$4:1234'
const busyView = { phase: 'busy', exclusive: true, generation: 'fixture-generation' }
const nativeBusyView = { ...busyView, nativeInput: 'busy', sendNow: true }

if (process.versions.electron) {
  const { app, ipcMain, session } = require('electron')
  const childProcess = require('node:child_process')
  const deny = () => { throw Error('离线夹具禁止启动子进程或外部连接') }
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) childProcess[name] = deny
  require('node-pty').spawn = deny
  const net = require('node:net')
  net.Socket.prototype.connect = deny
  const listen = net.Server.prototype.listen
  net.Server.prototype.listen = function (target, ...args) {
    if (typeof target !== 'string') return deny()
    return listen.call(this, target + '-composer-' + process.pid, ...args)
  }
  app.once('ready', () => {
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
      (_details, callback) => callback({ cancel: true }))
  })

  const fixture = globalThis.composerFixture = {
    status: { phase: 'connected', identity, clientToken: 'a'.repeat(32) },
    writes: [],
    events: [],
    transcriptReads: [],
    holdHistory: true,
    controlReads: [],
    view: process.env.TTMUX_COMPOSER_NATIVE === '1' ? nativeBusyView : busyView,
    submissions: [],
    sid: null,
    requests: [],
  }
  const handlers = {
    'pty:create': options => {
      if (!options.remote) return { id: 702, pid: 0 }
      assert.equal(options.remote.host, host)
      if (fixture.createFromSidebar && options.remote.claudeSessionId !== fixture.created?.id) return { id: 703, pid: 0 }
      assert.equal(options.remote.session, fixture.created ? 'ttmux-claude--' + fixture.created.id : 'composer-fixture')
      assert.equal(options.ticket, undefined)
      fixture.sid = options.remote.claudeSessionId
      fixture.paneId = options.paneId
      return { id, pid: 0 }
    },
    'pty:write': (pty, data) => {
      assert.ok(pty === id || pty === 702)
      fixture.writes.push({ data, phase: fixture.status.phase, token: fixture.status.clientToken })
      if (fixture.status.phase !== 'connected') throw Error('夹具已断线')
    },
    'pty:submit-message': (target, text, mode = 'enter', detailed = false) => {
      const reply = status => detailed ? { status } : status
      assert.deepEqual(target, { id, token: fixture.status.clientToken, identity, sid: fixture.sid })
      assert.equal(typeof text, 'string')
      const view = fixture.view
      assert.ok(mode === 'enter' || mode === 'sendNow')
      const nativeBusy = view.phase === 'busy' && view.nativeInput === 'busy'
      const writable = mode === 'enter' ? !!text && (view.phase === 'idle' || nativeBusy) : nativeBusy && view.sendNow === true
      const written = fixture.status.phase === 'connected' && view.exclusive && !!view.generation && writable
      const write = { text, mode, written, token: target.token, readCount: fixture.controlReads.length, invokedAt: Date.now() }
      fixture.submissions.push(write)
      if (!written) return reply('unavailable')
      fixture.view = { ...view, phase: 'busy' }
      if (fixture.delayText === text) return new Promise(resolve => {
        fixture.release = () => {
          write.returnedAt = Date.now()
          delete fixture.release
          resolve(reply('written'))
        }
      })
      write.returnedAt = Date.now()
      return reply('written')
    },
    'pty:resize': () => {},
    'pty:kill': () => {},
    'pty:isProcessRunning': () => false,
    'pty:isAgentRunning': () => false,
    'pty:isRemoteLaunched': () => true,
    'remote:status': pty => pty === 703 ? { phase: 'waiting' } : fixture.status,
    'remote:directory': () => ({ key: 'composer-fixture', connection: 'fixture', host, root }),
    'remote:session-controls': (target, request) => {
      if (fixture.sessionControls) return fixture.sessionControls(target, request)
      if (request.op !== 'read') return {}
      const view = fixture.view
      fixture.controlReads.push({ target, view })
      return { view }
    },
    'remoteQuota:read': () => null,
    'remote:transcript': (_pty, cursor, offset) => {
      const token = fixture.status.clientToken
      fixture.transcriptReads.push({ cursor, offset, length: fixture.events.length, token, held: fixture.holdHistory })
      const page = () => {
        const reset = cursor !== identity
        return { identity, offset: fixture.events.length, reset, more: false, complete: true,
          events: fixture.events.slice(reset ? 0 : offset) }
      }
      if (fixture.holdHistory) return new Promise(resolve => { fixture.releaseHistory = () => resolve(page()) })
      return page()
    },
  }
  globalThis.composerHandlers = handlers
  const handle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (channel, handler) => handle(channel, (event, ...args) => {
    if (Object.hasOwn(handlers, channel)) {
      fixture.requests.push(channel)
      return handlers[channel](...args)
    }
    if (channel.startsWith('remote:') || channel.startsWith('pty:')) return undefined
    return handler(event, ...args)
  })

  app.setAppPath(appRoot)
  require(path.join(appRoot, 'dist/main/index.cjs'))
} else if (require.main === module) {
  async function run() {
    if (!process.argv.includes('--native-only')) await withFixture(verify)
    if (!process.argv.includes('--local-only')) {
      for (const theme of ['light', 'dark']) await withFixture(verifyNative, { theme, native: true })
    }
  }
  run().catch(error => { console.error(error); process.exitCode = 1 })
}

async function verify({ page, state, append, connect, setView, shot, delayReply, releaseReply, holdHistory, releaseHistory, hook, report }) {
  const composer = page.locator('.compose-wrap[data-session]')
  const input = composer.getByRole('textbox', { name: 'CLI 对话输入框' })
  const send = composer.getByRole('button', { name: '发送消息', exact: true })
  const outbox = composer.locator('.composer-outbox')
  const queued = outbox.getByText('排队中', { exact: true })
  const receipt = page.getByText('排队消息已发送', { exact: true })
  const [first, second, third, fourth, interrupted, afterReconnect, delayed] =
    ['回车首轮', '点击第二条', '连续发送第三条', '首轮完成后新增', '断线时已写入', '重连后新消息', '延迟回执复显']
  const idle = { phase: 'idle', exclusive: true, generation: 'fixture-generation' }
  const busy = { ...idle, phase: 'busy' }
  const sent = []
  let lastRead = 0
  report.echo = []
  report.turnOrder = []

  async function enqueue(text, via = 'enter') {
    await input.fill(text)
    if (via === 'click') await send.click()
    else {
      await input.evaluate((element, { text, selector }) => {
        window.fixtureEcho = new Promise(resolve => {
          element.addEventListener('keydown', event => {
            const started = performance.now()
            const observer = new MutationObserver(check)
            function check() {
              if (![...document.querySelectorAll(selector)].some(row => row.textContent === text && row.getClientRects().length)) return
              observer.disconnect()
              resolve({ text, milliseconds: performance.now() - started, echoedAt: Date.now() })
            }
            observer.observe(document.body, { childList: true, subtree: true, characterData: true })
          }, { capture: true, once: true })
        })
      }, { text, selector: text === delayed ? '.chat-message.user[data-pending-message]' : '.composer-outbox .outbox-text' })
      await input.press('Enter')
    }
    await outbox.getByText(text, { exact: true }).waitFor()
    if (via === 'enter') report.echo.push(await page.evaluate(() => window.fixtureEcho))
  }

  async function waitWrite(text) {
    sent.push(text)
    const fixture = await until(async () => {
      const snapshot = await state()
      if (snapshot.submissions.length >= sent.length) return snapshot
    }, '没有转交消息 ' + text)
    assert.deepEqual(fixture.submissions.map(write => write.text), sent)
    const write = fixture.submissions.at(-1)
    assert.equal(write.written, true)
    assert.equal(write.mode, 'enter', '本地排队转交不得触发强制发送')
    assert.ok(write.readCount > lastRead, '发送必须使用新的远端读取')
    const read = fixture.controlReads[write.readCount - 1]
    assert.deepEqual(read.view, idle)
    assert.equal(read.target.token, write.token)
    lastRead = write.readCount
  }

  async function assertNoWrite() {
    const fixture = await state()
    assert.deepEqual(fixture.submissions.map(write => write.text), sent)
    assert.deepEqual(fixture.writes, [], '托管对话不应走原始 PTY 写入')
  }

  async function readView(view, token) {
    const before = (await state()).controlReads.length
    await setView(view)
    await until(async () => (await state()).controlReads.slice(before).some(read =>
      (!token || read.target.token === token) &&
      read.view.phase === view.phase && read.view.exclusive === view.exclusive && read.view.generation === view.generation),
    '客户端没有读取预设的远端状态')
  }

  async function acknowledge(text, expectReceipt = true) {
    assert.ok((await state()).submissions.some(write => write.text === text && write.written))
    const id = randomUUID()
    await append({ id: id + ':0', kind: 'user', history: 'user_message', text })
    const turn = page.locator('.chat-turn').filter({ has: page.getByText(text, { exact: true }) })
    await turn.waitFor()
    if (expectReceipt) await receipt.waitFor()
    return { id, turn }
  }

  async function finish(prompt, reply) {
    const assistant = randomUUID()
    await append(
      { id: assistant + ':0', parent: prompt.id, kind: 'assistant', text: reply },
      { id: assistant + ':end', kind: 'end', history: 'end_turn', text: '' },
    )
    await prompt.turn.getByText(reply, { exact: true }).waitFor()
  }

  await input.waitFor()
  await until(async () => (await state()).controlReads.length > 0, '主窗口没有读取远端状态')
  await enqueue(first)
  await enqueue(second, 'click')
  await enqueue(third)
  await until(async () => (await queued.count()) === 3, '三条连续消息应显示排队中')
  await assertNoWrite()
  await shot('01-连续排队')

  await readView(idle)
  await until(async () => (await state()).transcriptReads.some(read => read.held), '未发起首次历史基线读取')
  await assertNoWrite()
  await shot('01b-等待首次历史基线')
  await releaseHistory()
  await waitWrite(first)
  await outbox.getByText(first, { exact: true }).waitFor()
  assert.equal(await receipt.count(), 0, '未读到匹配历史便显示了发送成功')
  const bubble = page.locator('[data-pending-message]').filter({ hasText: first })
  await bubble.waitFor()
  report.bubble = await bubble.evaluate(element => {
    const box = element.getBoundingClientRect()
    const turn = element.parentElement.getBoundingClientRect()
    return { leftGap: box.left - turn.left, rightGap: turn.right - box.right }
  })
  assert.ok(report.bubble.leftGap > report.bubble.rightGap && Math.abs(report.bubble.rightGap) <= 2,
    '本地气泡未贴齐同一回合的右侧')
  await shot('02-右对齐气泡等待远端记录')
  const firstPrompt = await acknowledge(first,false)
  await bubble.waitFor({ state: 'detached' })
  assert.equal(await page.locator('.chat-message.user').getByText(first, { exact: true }).count(), 1)
  await shot('03-历史确认已发送')
  const activity = page.locator('.chat-activity:not([data-preview-kind])')
  await hook('pre_tool', 'Bash', 'stale-token')
  assert.equal(await activity.count(), 0, '旧连接的 hook 不应出现在会话中')
  await hook('pre_tool', 'Bash')
  await activity.filter({ hasText: 'Claude 正在调用 Bash' }).waitFor()
  await shot('03b-hook工具活动')
  await hook('post_tool', 'Bash')
  await activity.filter({ hasText: 'Claude 已收到 Bash 的结果' }).waitFor()
  await assertNoWrite()

  const tool = 'toolu_composer_fixture'
  await append({ parent: firstPrompt.id, kind: 'start', tool, name: 'Bash', text: '读取验收清单' })
  const step = firstPrompt.turn.locator('.chat-operation').filter({ hasText: '读取验收清单' })
  await step.getByText(/等待工具结果/).waitFor()
  report.turnOrder.push('工具步骤')
  await shot('04-增量步骤进行中')
  const intermediate = '已找到验收清单，正在核对条目'
  await append({ kind: 'assistant', text: intermediate })
  await firstPrompt.turn.getByText(intermediate, { exact: true }).waitFor()
  assert.equal(await firstPrompt.turn.getByText('首轮已完成', { exact: true }).count(), 0)
  report.turnOrder.push('中间文本')
  await append({ kind: 'result', tool, failed: false, code: 0, text: '验收清单已读取' })
  await step.getByText(/已完成/).waitFor()
  assert.ok((await state()).transcriptReads.some(read => read.cursor === identity && read.offset > 0 && read.length > read.offset),
    '工具步骤应通过非零游标的增量读取到达')
  await step.locator('summary').click()
  await step.getByText('验收清单已读取', { exact: true }).waitFor()
  await shot('05-增量步骤完成')
  await assertNoWrite()

  await finish(firstPrompt, '首轮已完成')
  await activity.waitFor({ state: 'detached' })
  report.turnOrder.push('最后正文')
  const ordered = await firstPrompt.turn.locator('[data-chat-event]').allTextContents()
  const positions = ['读取验收清单', intermediate, '首轮已完成'].map(text => ordered.findIndex(value => value.includes(text)))
  assert.ok(positions[0] >= 0 && positions[0] < positions[1] && positions[1] < positions[2], JSON.stringify(ordered))
  await shot('05b-同轮内容顺序')
  await enqueue(fourth, 'click')
  await readView({ ...idle, exclusive: false })
  await assertNoWrite()
  await readView({ phase: 'idle', exclusive: true })
  await assertNoWrite()

  await setView(idle)
  await waitWrite(second)
  await hook('prompt')
  await activity.filter({ hasText: 'Claude 已收到用户消息' }).waitFor()
  const secondPrompt = await acknowledge(second)
  await secondPrompt.turn.getByText(second, { exact: true }).waitFor()
  const secondRow = outbox.locator('.outbox-row').filter({ has: page.getByText(second, { exact: true }) })
  await secondRow.getByText('远端已收到', { exact: true }).waitFor()
  await assertNoWrite()
  await setView(idle)
  await waitWrite(third)
  await secondRow.waitFor({ state: 'detached' })
  const events = (await state()).events
  assert.equal(events.filter(event => event.history === 'end_turn').length, 1, '第二轮无轮末记录也应继续转交第三条')
  await shot('05c-已收件无轮末读到空闲后续发')
  await finish(await acknowledge(third), '第三轮已完成')
  await assertNoWrite()

  await setView(idle)
  await waitWrite(fourth)
  await finish(await acknowledge(fourth), '首轮后的新增消息已完成')
  await receipt.waitFor({state:'detached',timeout:6000})
  await assertNoWrite()

  await setView(busy)
  await enqueue(interrupted)
  await setView(idle)
  await waitWrite(interrupted)
  await until(() => outbox.getByText(interrupted, { exact: true }).isVisible(), '断线前应留有待确认消息')
  await connect('waiting')
  await until(() => input.isDisabled(), '断线后输入框应禁用')
  await shot('06-已写未确认时断线')
  const newToken = 'b'.repeat(32)
  await setView(idle)
  await holdHistory()
  await connect('connected', newToken)
  await until(() => input.isEnabled(), '重连后输入框未恢复')
  await until(async () => (await state()).controlReads.some(read =>
    read.target.token === newToken && read.view.phase === 'idle'), '重连后没有读取新连接的 idle')
  await until(async () => (await state()).transcriptReads.some(read => read.token === newToken && read.held),
    '重连后没有发起新连接的历史基线读取')
  await assertNoWrite()
  await shot('06b-等待重连历史基线')
  await releaseHistory()
  await sleep(2100)
  await assertNoWrite()
  await shot('07-重连未重投')
  await finish(await acknowledge(interrupted, false), '断线消息的迟到历史')

  await enqueue(afterReconnect, 'click')
  await waitWrite(afterReconnect)
  const prompt = await acknowledge(afterReconnect, false)
  assert.equal(await receipt.count(),0,'单条正常发送应保持安静')
  await finish(prompt, '重连后的正常发送已完成')
  await assertNoWrite()
  await shot('08-重连后的正常发送')
  await delayReply(delayed)
  await enqueue(delayed)
  await setView(idle)
  await waitWrite(delayed)
  const held = (await state()).submissions.at(-1)
  assert.equal(held.returnedAt, undefined)
  assert.ok(await outbox.getByText(delayed, { exact: true }).isVisible(), 'IPC 尚未返回时应立即本地复显')
  await shot('09-发送回执被延迟')
  await sleep(1000)
  await releaseReply()
  await outbox.getByText('等待远端确认', { exact: true }).waitFor()
  const replied = (await state()).submissions.at(-1)
  report.delayedReply = { heldMilliseconds: replied.returnedAt - replied.invokedAt, echo: report.echo.at(-1) }
  assert.ok(report.delayedReply.heldMilliseconds >= 1000)
  assert.ok(report.delayedReply.echo.echoedAt < replied.returnedAt)
  await finish(await acknowledge(delayed, false), '延迟回执消息已完成')
  await assertNoWrite()
  await setView(idle)
  await enqueue('迟迟未记录')
  await waitWrite('迟迟未记录')
  await enqueue('人工核对后的下一条')
  const awaiting = outbox.getByText('等待远端确认', { exact: true })
  await awaiting.waitFor()
  await queued.waitFor()
  for (const [theme, label] of [['dark', '深色'], ['light', '浅色']]) {
    await page.getByRole('button', { name: '切换至' + label }).click()
    await page.waitForFunction(t => document.documentElement.dataset.theme === t, theme)
    const textLeft = locator => locator.evaluate(element => {
      const range = document.createRange()
      range.selectNodeContents(element)
      return range.getBoundingClientRect().left
    })
    const [waitingLeft, queuedLeft] = await Promise.all([textLeft(awaiting), textLeft(queued)])
    assert.ok(Math.abs(waitingLeft - queuedLeft) <= 0.5, '等待确认和排队状态的文字左侧未对齐')
    await shot('10-队列状态对齐-' + theme)
  }
  const discard = outbox.getByRole('button', { name: '已核对，移出队列' })
  await discard.waitFor({timeout:23000})
  await assertNoWrite()
  await setView(idle)
  await discard.click()
  await waitWrite('人工核对后的下一条')
  await finish(await acknowledge('人工核对后的下一条', true), '人工核对后继续发送')
  await assertNoWrite()
  console.log('通过回车、点击、FIFO、首轮完成后发送、增量步骤和断线不重投验收')
}

async function verifyNative({ page, state, append, setView, releaseHistory, hook, shot, report }, { theme }) {
  const composer = page.locator('.compose-wrap[data-session]')
  const input = composer.getByRole('textbox', { name: 'CLI 对话输入框' })
  const send = composer.getByRole('button', { name: '发送消息', exact: true })
  const outbox = composer.locator('.composer-outbox')
  const rows = outbox.locator('.outbox-row')
  const row = index => rows.nth(index)
  const action = (index, name) => row(index).getByRole('button', { name, exact: true })
  const immediate = index => action(index, '立即送出')
  const original = ['第一条待发', '第二条待发', '第三条待发', '第四条待撤回']
  const edited = original.slice(0, 3).map(text => text + '（已编辑）')
  const idle = { ...busyView, phase: 'idle' }
  const expected = []

  async function verifyWrites() {
    const fixture = await state()
    assert.deepEqual(fixture.submissions.map(({ text, mode, written }) => ({ text, mode, written })), expected)
    assert.deepEqual(fixture.writes, [], '托管对话不得绕过提交 IPC')
  }

  async function expectWrite(text, mode) {
    expected.push({ text, mode, written: true })
    await until(async () => (await state()).submissions.length >= expected.length, '未收到提交 ' + text)
    await verifyWrites()
  }

  async function verifyRows(texts) {
    await until(async () => {
      const shown = await rows.locator('.outbox-text').allTextContents()
      return JSON.stringify(shown) === JSON.stringify(texts)
    }, '发件箱顺序与预期不同 ' + texts.join('、'))
  }

  async function finish(text, reply) {
    await append(
      { kind: 'user', history: 'user_message', text },
      { kind: 'assistant', text: reply },
      { kind: 'end', history: 'end_turn', text: '' },
    )
    await page.locator('.chat-turn').getByText(reply, { exact: true }).waitFor()
  }

  await input.waitFor()
  await page.waitForFunction(value => document.documentElement.dataset.theme === value, theme)
  await until(async () => (await state()).transcriptReads.some(read => read.held), '未发起初始历史基线读取')
  await releaseHistory()
  await hook('prompt')
  await until(async () => (await state()).controlReads.some(read => read.view.nativeInput === 'busy' && read.view.sendNow),
    '客户端未读取忙碌时可信的原生输入和立即送出能力')

  for (const [index, text] of original.entries()) {
    await input.fill(text)
    if (index === 1) await send.click()
    else await input.press('Enter')
    await outbox.getByText(text, { exact: true }).waitFor()
  }
  await verifyRows(original)
  assert.equal(await outbox.getByText('远端排队中', { exact: true }).count(), 0)
  assert.equal(await outbox.locator('.outbox-row[data-state="waiting"]').count(), original.length)
  await until(() => immediate(0).isEnabled(), '只有队首应可立即送出')
  for (const index of [1, 2, 3]) {
    assert.ok(await immediate(index).isDisabled(), '后项的立即送出必须禁用')
    assert.ok(await action(index, '撤回编辑').isEnabled(), '后项仍可撤回')
  }
  await verifyWrites()
  await shot(theme + '-忙碌时本地队列')

  await action(3, '撤回编辑').click()
  await row(3).getByRole('textbox', { name: '编辑排队消息' }).waitFor()
  assert.equal(await row(3).getAttribute('data-state'), 'editing')
  await action(3, '移出队列').click()
  const current = original.slice(0, 3)
  const unrelatedDraft = '主输入框正在编辑的独立草稿'
  await input.fill(unrelatedDraft)
  await verifyRows(current)
  // 先编辑中间项，确认重新发送沿用原位置，随后逐条编辑队首和队尾。
  for (const index of [1, 0, 2]) {
    await action(index, '撤回编辑').click()
    const editor = row(index).locator('.outbox-editor').and(row(index).getByRole('textbox', { name: '编辑排队消息' }))
    await editor.waitFor()
    assert.equal(await row(index).getAttribute('data-state'), 'editing')
    assert.equal(await rows.count(), current.length)
    assert.equal(await editor.inputValue(), current[index])
    assert.equal(await input.inputValue(), unrelatedDraft, '撤回编辑不得覆盖主输入框草稿')
    if (index === 0) {
      await until(() => immediate(1).isEnabled(), '首条编辑未重新发送时，第二条应允许立即送出')
      assert.ok(await immediate(2).isDisabled(), '第三条仍不能立即送出')
      await shot(theme + '-首条编辑时第二条可立即送出')
    }
    await editor.fill(edited[index])
    if (index === 1) await shot(theme + '-中间条目就地编辑')
    await action(index, '重新发送').click()
    current[index] = edited[index]
    await verifyRows(current)
    assert.equal(await row(index).getAttribute('data-state'), 'waiting')
    assert.equal(await input.inputValue(), unrelatedDraft)
    if (index === 0) assert.ok(await immediate(1).isDisabled(), '首条归位后第二条应恢复禁用')
    await verifyWrites()
  }
  await shot(theme + '-逐条编辑后恢复原顺序')

  await immediate(0).click()
  await expectWrite(edited[0], 'sendNow')
  assert.equal(await input.inputValue(), unrelatedDraft)
  assert.equal((await state()).events.length, 0, '验证立即送出期间仍无远端收件及结束记录')
  assert.equal(await row(1).getAttribute('data-state'), 'waiting')
  assert.equal(await row(2).getAttribute('data-state'), 'waiting')
  await shot(theme + '-只立即送出队首')

  // 逐轮恢复空闲，核对两个后项仍以普通发送按原顺序转交。
  await finish(edited[0], '第一条已完成')
  for (const index of [1, 2]) {
    await setView(idle)
    await expectWrite(edited[index], 'enter')
    await finish(edited[index], '该条已完成 ' + index)
  }
  await verifyWrites()
  await until(async () => await rows.count() === 0, '第三条历史确认后队列应清空')
  report.theme = theme
  report.submissions = expected
  console.log('通过 ' + theme + ' 本地排队、逐条编辑保序和单条立即送出验收')
}

async function until(check, message, timeout = 12000) {
  const deadline = Date.now() + timeout
  do {
    const result = await check()
    if (result) return result
    await sleep(50)
  } while (Date.now() < deadline)
  assert.fail(message)
}

// 外部用例可直接 require 本文件并调用 withFixture(async fixture => { ... })。
 // releaseHistory 释放首次基线。output 独立写入 PTY 输出，append 才会补入记录并唤起读取。
async function withFixture(run, options = {}) {
  const { _electron } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core')
  assert(fs.existsSync(path.join(appRoot, 'dist/main/index.cjs')), '请先运行 npm run build')
  const artifacts = fs.mkdtempSync(path.join(process.env.COMPOSER_QA_ROOT || os.tmpdir(), 'ttmux-composer-'))
  const home = path.join(artifacts, 'home')
  const profile = path.join(home, 'profile')
  for (const folder of ['Roaming', 'Local', 'Temp', 'Documents', '.ttmux', 'profile/sessions']) {
    fs.mkdirSync(path.join(home, folder), { recursive: true })
  }
  fs.writeFileSync(path.join(profile, 'first-run-install-v1'), 'portable')
  options.prepareProfile?.(profile)
  fs.writeFileSync(path.join(home, '.ttmux/config.json'), JSON.stringify({
    newSessionClaude: 'never', quakeHotkey: '', ballDoNotDisturb: true, theme: options.theme || 'light',
  }))
  const uuid = randomUUID()
  fs.writeFileSync(path.join(profile, 'sessions/session.json'), JSON.stringify({
    version: 2, activeWorkspaceIndex: 0,
    workspaces: [{ uuid, name: title, topic: title, cwd: home, splitLayout: { type: 'leaf', paneId: 1 },
      panes: [{ type: 'terminal', title, cwd: home, remote: { host, session: 'composer-fixture', root, claudeSessionId: uuid } }] }],
  }))
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'Roaming'),
    LOCALAPPDATA: path.join(home, 'Local'), TEMP: path.join(home, 'Temp'), TMP: path.join(home, 'Temp'),
    CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    TTMUX_COMPOSER_NATIVE: options.native ? '1' : '0',
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  let electron
  try {
    electron = await _electron.launch({ executablePath: require('electron'),
      args: [options.entrypoint || __filename, '--user-data-dir=' + profile, '--disable-background-networking', '--proxy-server=http://127.0.0.1:1'],
      cwd: home, env })
    const page = await until(() => electron.windows().find(window => window.url().endsWith('/index.html')), '正常主窗口未加载')
    page.setDefaultTimeout(12000)
    const window = await electron.browserWindow(page)
    await window.evaluate(win => { win.unmaximize(); win.setContentSize(1440, 900); win.show(); win.focus() })
    const state = () => electron.evaluate(() => globalThis.composerFixture)
    const report = {}
    const delayReply = text => electron.evaluate((_electron, text) => { globalThis.composerFixture.delayText = text }, text)
    const releaseReply = () => electron.evaluate(() => { globalThis.composerFixture.release() })
    const holdHistory = () => electron.evaluate(() => { globalThis.composerFixture.holdHistory = true })
    const releaseHistory = () => electron.evaluate(() => {
      const fixture = globalThis.composerFixture
      fixture.holdHistory = false
      fixture.releaseHistory()
      delete fixture.releaseHistory
    })
    const hook = (kind, tool, token) => window.evaluate((win, item) => {
      const fixture = globalThis.composerFixture
      fixture.activitySeq = (fixture.activitySeq || 0) + 1
      win.webContents.send('claude:update', { [fixture.paneId]: {
        source: 'remote', sessionId: fixture.sid, currentTool: item.tool, remoteControl: {
          connection: item.token || fixture.status.clientToken, phase: item.kind === 'approval' ? 'approval' : 'busy', phaseAt: Date.now(),
          activitySeq: fixture.activitySeq, activityKind: item.kind, usage: {},
        },
      } })
    }, { kind, tool, token })
    const setView = view => window.evaluate((win, value) => {
      const fixture = globalThis.composerFixture
      fixture.view = value
      if (value.phase !== 'idle' || fixture.status.phase !== 'connected') return
      win.webContents.send('claude:update', { [fixture.paneId]: {
        source: 'remote', sessionId: fixture.sid, remoteControl: {
          connection: fixture.status.clientToken, phase: 'idle', phaseAt: Date.now(), usage: {},
          activitySeq: fixture.activitySeq = (fixture.activitySeq || 0) + 1, activityKind: 'stop',
        },
      } })
    }, view)
    const output = data => window.evaluate((win, { id, data }) => {
      win.webContents.send('pty:data', id, data, globalThis.composerFixture.status.clientToken)
    }, { id, data })
    const append = (...events) => window.evaluate((win, { id, records }) => {
      const fixture = globalThis.composerFixture
      for (const record of records) fixture.events.push({ logOffset: fixture.events.length, ...record })
      // 用真实的 PTY 输出通知唤起客户端的增量读取。
      win.webContents.send('pty:data', id, '\r\n离线历史更新\r\n', fixture.status.clientToken)
    }, { id, records: events.map(event => ({ id: randomUUID() + ':0', time: new Date().toISOString(), cwd: root, ...event })) })
    const connect = (phase, clientToken) => window.evaluate((win, { id, status }) => {
      globalThis.composerFixture.status = status
      win.webContents.send('remote:status', id, status)
    }, { id, status: { phase, identity, clientToken } })
    const shot = name => page.screenshot({ path: path.join(artifacts, name + '.png'), scale: 'css' })
    console.log('验收产物目录', artifacts)
    try {
      await run({ electron, page, state, append, connect, setView, shot, delayReply, releaseReply, holdHistory, releaseHistory, hook, output, report }, options)
    } catch (error) {
      await shot('失败现场').catch(() => {})

      throw error
    } finally {
      fs.writeFileSync(path.join(artifacts, 'transport.json'), JSON.stringify(await state(), null, 2))
      fs.writeFileSync(path.join(artifacts, 'report.json'), JSON.stringify(report, null, 2))
    }
  } finally {
    await electron?.close()
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

module.exports = { withFixture, until }
