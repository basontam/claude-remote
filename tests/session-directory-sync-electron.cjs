const assert = require('node:assert/strict')
const { withFixture } = require('./composer-offline-electron.cjs')

if (process.versions.electron) {
  // 保留正式客户端的入口、界面和预加载层，仅在进程边界模拟远端数据。
  const handlers = globalThis.composerHandlers
  const log = globalThis.composerFixture.fileOps = []
  handlers['remote:files'] = (_id, _req, op, path) => {
    log.push([op,path])
    if (op === 'list') return { more:false,entries:path
      ? [{name:'交付.md',kind:'file',size:12}]
      : [{name:'交付物',kind:'dir',size:0}] }
    if (op === 'upload') return '文件.txt'
    throw Error('意外的文件操作')
  }
  handlers['remote:create-folder'] = (_id, _key, path, name) => { log.push(['mkdir',path,name]) }
  handlers['workbench:request'] = data => {
    if (data.op === 'newClaude') {
      globalThis.composerFixture.created = {id:data.id}
      return {host:data.host,claudeSessionId:data.id,session:'ttmux-claude--'+data.id,attachmentRoot:null}
    }
    if (data.op === 'preview') {
      log.push(['preview',data.local,data.remote,data.direction])
      return {token:'demo',bootstrap:false,blockedReason:null,needsOverwrite:['.env'],sensitive:['.env'],
        changes:[{path:'交付.md',kind:'Add',sourceBytes:12},{path:'.env',kind:'Modify',sourceBytes:10}]}
    }
    if (data.op === 'execute') log.push(['execute'])
    return []
  }
} else {
  withFixture(verify, { entrypoint: __filename }).catch(error => { console.error(error); process.exitCode=1 })
}

async function verify({page, state, shot}) {
  const button=(name,root=page)=>root.getByRole('button',{name,exact:true})
  await page.getByText('点击重新连接 composer-fixture.invalid').click()
  await page.locator('#chat-toolbar-slot .chat-mode').waitFor()
  const toolbar = page.locator('.terminal-actions')
  await button('文件',toolbar).click()
  await page.getByRole('treeitem',{name:'交付物'}).click()
  await page.getByRole('treeitem',{name:'交付.md'}).waitFor()
  await button('新建文件夹').click()
  const dialog=page.locator('.remote-file-dialog')
  await dialog.locator('input').fill('新目录')
  await button('创建',dialog).click()
  await page.getByRole('navigation',{name:'远端文件位置'}).getByText('新目录').waitFor()
  await button('上传',page.locator('.file-navigation-actions')).click()
  await button('删除 交付.md').click()
  await page.getByRole('alertdialog').waitFor()
  await shot('远端文件确认')
  await button('取消',dialog).click()
  assert.deepEqual((await state()).fileOps.filter(item=>item[0]!=='list'),[['mkdir','交付物','新目录'],['upload','交付物/新目录']])
  await button('文件',toolbar).click()
  await button('同步',toolbar).click()
  const panel=page.locator('.directory-sync-panel')
  await button('绑定同步目录',panel).click()
  await panel.getByLabel('本地路径').fill('D:\\工作区\\月报')
  await panel.getByLabel('远端路径').fill('/opt/claude-code/workspace/claude/month')
  await shot('浅色绑定')
  await button('保存目录',panel).click()
  await panel.getByText('下载到本地').waitFor()
  await button('切换至深色').click()
  await button('同步',toolbar).click()
  await panel.getByText('下载到本地').waitFor()
  await shot('深色同步')
  await panel.getByText('下载到本地').click()
  const file=panel.getByRole('checkbox',{name:'.env'})
  await file.waitFor()
  assert.equal(await file.isChecked(),false)
  assert.equal(await button('同步并验证',panel).isEnabled(),true)
  await file.check()
  assert.equal(await button('同步并验证',panel).isEnabled(),false)
  await shot('覆盖复核')
  assert.deepEqual((await state()).fileOps.at(-1),['preview','D:\\工作区\\月报','/opt/claude-code/workspace/claude/month','download'])
  await button('取消',panel).click()
  await button('同步',toolbar).click()
  await button('新建或恢复远端会话').click()
  const create=page.locator('.remote-session-popover')
  await create.getByPlaceholder('使用默认名称').fill('季度核对')
  await create.getByRole('switch').check()
  await create.getByLabel('本地路径').fill('D:\\工作区\\季报')
  await create.getByLabel('远端路径').fill('/opt/claude-code/workspace/claude/quarter')
  await shot('新会话绑定')
  await button('确认新建',create).click()
  await create.waitFor({state:'hidden'})
  await button('同步',toolbar).click()
  await panel.getByText('D:\\工作区\\季报',{exact:true}).waitFor()
  await page.locator('.terminal-nav').getByText('离线交互验收',{exact:true}).click()
  await button('同步',toolbar).click()
  await panel.getByText('D:\\工作区\\月报',{exact:true}).waitFor()
  console.log('通过新建与切换会话目录绑定、文件操作、下载预览与敏感覆盖复核')
}
