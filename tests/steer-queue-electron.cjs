const assert = require('node:assert/strict')
const { withFixture, until } = require('./composer-offline-electron.cjs')

async function verify({page, electron, state, releaseHistory, hook, shot}) {
  await page.getByText('点击重新连接 composer-fixture.invalid').click()
  await until(async ()=>(await state()).transcriptReads.some(read=>read.held),'未请求会话记录')
  await releaseHistory()
  await hook('prompt')
  const win = await electron.browserWindow(page)
  await win.evaluate(win=>{
    const f=globalThis.composerFixture
    f.events.push({kind:'user',history:'user_message',text:'核对项目',logOffset:0,id:'u:0',time:new Date().toISOString()},
      {kind:'assistant',text:'正在核对目录。',logOffset:1,id:'a:0',time:new Date().toISOString()})
    win.webContents.send('remote:transcript-changed',701,f.status.clientToken)
  })
  await page.getByText('正在核对目录。',{exact:true}).waitFor()
  const input=page.getByRole('textbox',{name:'CLI 对话输入框'})
  const rows=page.locator('.outbox-row')
  const action=(i,name)=>rows.nth(i).getByRole('button',{name,exact:true})
  for (const text of ['核对顺序','补充要求']) {
    await input.fill(text)
    await input.press('Enter')
    await rows.getByText(text,{exact:true}).waitFor()
  }
  await until(()=>action(0,'立即送出').isEnabled(),'队首无法插话')
  assert.ok(await action(1,'立即送出').isDisabled())
  await action(1,'编辑待发消息').click()
  await rows.locator('textarea').fill('补充说明')
  await rows.locator('textarea').press('Enter')
  assert.deepEqual(await rows.locator('.outbox-text').allTextContents(),['核对顺序','补充说明'])
  await input.fill('不随行内操作提交的草稿')
  await shot('待发消息')
  await action(0,'立即送出').click()
  await until(async ()=>(await state()).submissions.length,'未收到插话')
  assert.deepEqual((await state()).submissions.map(x=>[x.text,x.mode,x.written]),[['核对顺序','sendNow',true]])
  assert.equal(await input.inputValue(),'不随行内操作提交的草稿')
  assert.deepEqual((await state()).writes,[])
  console.log('通过增量通知、编辑顺序、队首插话与草稿隔离')
}
withFixture(verify,{native:true}).catch(error=>{ console.error(error); process.exitCode=1 })
