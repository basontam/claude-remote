const assert = require('node:assert/strict')

const { withFixture } = require('./composer-offline-electron.cjs')

async function verify({ electron, page, shot, report }) {
  const window = await electron.browserWindow(page)
  const lower = page.locator('#chat-toolbar-slot .chat-mode')
  await page.getByText('点击重新连接 composer-fixture.invalid').click()
  await lower.waitFor()
  await page.locator('.directory-sync-trigger').waitFor()
  const rows = report.measurements = []
  const switches = report.viewSwitches = []
  const conversation = lower.getByRole('button', { name:'会话模式', exact:true })
  const terminal = lower.getByRole('button', { name:'终端模式', exact:true })

  async function switchTo(button, other, view) {
    await button.click()
    await page.waitForFunction(name =>
      document.querySelector('.chat-mode button[aria-pressed=true]')?.textContent === name, view)
    const pressed = [await button.getAttribute('aria-pressed'), await other.getAttribute('aria-pressed')]
    assert.deepEqual(pressed, ['true', 'false'])
    switches.push({ width:await page.evaluate(() => innerWidth), theme:await page.locator('html').getAttribute('data-theme'),
      view, selected:pressed[0], other:pressed[1] })
  }

  async function measure(width, height, theme, view = '会话模式') {
    const axis = await page.evaluate(() => {
      const command = document.querySelector('.terminal-command')
      const toolbar = command.querySelector('.terminal-actions')
      const views = command.querySelector('.chat-mode')
      const actions = [views, ...toolbar.querySelectorAll(':scope > button, .directory-sync-trigger')]
        .map(element => element.getBoundingClientRect()).sort((a, b) => a.left - b.left)
      const crumb = command.querySelector('.terminal-crumb').getBoundingClientRect()
      const center = box => (box.top + box.bottom) / 2
      const row = command.getBoundingClientRect()
      const bottomBorder = parseFloat(getComputedStyle(command).borderBottomWidth)
      const rowCenter = center(row) - bottomBorder / 2
      const outline = views.getBoundingClientRect()
      const css = getComputedStyle(views)
      const edges = ['Left', 'Right', 'Top', 'Bottom']
      const padding = Object.fromEntries(edges.map(edge => [edge.toLowerCase(), parseFloat(css['padding' + edge])]))
      const border = Object.fromEntries(edges.map(edge => [edge.toLowerCase(), parseFloat(css['border' + edge + 'Width'])]))
      const buttons = [...views.querySelectorAll('button')].map(button => {
        const rect = button.getBoundingClientRect()
        return { label:button.textContent, rect:rect.toJSON(), gap:{
          left:rect.left - outline.left - border.left,
          right:outline.right - rect.right - border.right,
          top:rect.top - outline.top - border.top,
          bottom:outline.bottom - rect.bottom - border.bottom,
        } }
      })
      return {
        width: innerWidth, height: innerHeight, theme: document.documentElement.dataset.theme,
        brand: document.querySelector('.desk-chrome strong').textContent,
        rightInset: parseFloat(getComputedStyle(command).paddingRight),
        lastActionRight: actions.at(-1).right,
        maximumActionCenterDelta: Math.max(...actions.map(action => Math.abs(center(action) - rowCenter))),
        minimumActionGap: Math.min(...actions.slice(1).map((action, index) => action.left - actions[index].right)),
        crumbGap: actions[0].left - crumb.right,
        segment: { outline:outline.toJSON(), padding, border, buttons },
      }
    })
    const screenshot = view === '会话模式' ? width + '-' + theme : width + '-' + theme + '-' + view
    await shot(screenshot)
    rows.push({ ...axis, view, screenshot: screenshot + '.png' })
    assert.deepEqual([axis.width, axis.height, axis.theme], [width, height, theme])
    assert.equal(axis.brand, 'Claude Remote')
    const { padding, buttons } = axis.segment
    assert.ok(padding.left > 0 && padding.right > 0, '模式组左右应保留内边距')
    assert.deepEqual(buttons.map(button => button.label), ['会话模式', '终端模式'])
    for (const button of buttons) {
      assert.ok(button.rect.width > 0 && button.rect.height > 0)
      for (const [edge, inset] of Object.entries(padding)) {
        // 容纳窗口缩放造成的 CSS 分数坐标舍入，同时保留实际内边距。
        assert.ok(button.gap[edge] >= inset - 0.05,
          `${width}×${height} ${theme} ${view} ${button.label} ${edge} 点击矩形侵入内边距：${button.gap[edge]} < ${inset}`)
      }
    }
    assert.ok(axis.maximumActionCenterDelta <= 1, '主工具栏按钮偏离行中心')
    assert.ok(Math.abs(axis.lastActionRight - (width - axis.rightInset)) <= 1 &&
      axis.minimumActionGap >= -1 && axis.crumbGap >= -1, '工具栏右侧留白异常或按钮重叠')
    console.log(JSON.stringify(rows.at(-1)))
  }

  for (const [width, height] of [[1440, 900], [800, 620]]) {
    await window.evaluate((win, [w, h]) => win.setContentSize(w, h), [width, height])
    await page.waitForFunction(([w, h]) => innerWidth === w && innerHeight === h, [width, height])
    assert.deepEqual(await window.evaluate(win => win.getContentSize()), [width, height])
    for (const [theme, label] of [['light', '浅色'], ['dark', '深色']]) {
      await page.getByRole('button', { name: '切换至' + label }).click()
      await page.waitForFunction(t => document.documentElement.dataset.theme === t, theme)
      await measure(width, height, theme)
      await switchTo(terminal, conversation, '终端模式')
      await page.locator('.terminal-page[data-native-cli=true]').waitFor()
      await measure(width, height, theme, '终端模式')
      await switchTo(conversation, terminal, '会话模式')
    }
  }

  await page.getByRole('button', { name: '专注', exact: true }).click()
  await page.getByRole('button', { name: '退出专注', exact: true }).waitFor()
  await measure(800, 620, 'dark', '专注')
}

withFixture(verify).catch(error => { console.error(error); process.exitCode = 1 })
