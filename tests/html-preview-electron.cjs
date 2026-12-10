const {app,BrowserWindow,session,webContents}=require('electron')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')

async function run(){
  const temp=process.env.TTMUX_TEST_USER_DATA
  if(!temp)throw Error('请通过 tests/run-electron.cjs 使用隔离的用户数据目录')
  app.setPath('userData',temp)
  app.setPath('sessionData',temp)
  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND')
  const preview=require('./load-html-preview.cjs')(temp)
  preview.registerHtmlPreviewScheme()
  await app.whenReady()
  const owner=new BrowserWindow({width:520,height:320,show:false,webPreferences:{contextIsolation:true,sandbox:true,nodeIntegration:false,webviewTag:true,backgroundThrottling:false}})
  preview.attachBrowserGuests(owner.webContents)
  const host=path.join(temp,'host.html')
  fs.writeFileSync(host,'<!doctype html><style>body{margin:0}webview{width:100vw;height:100vh}</style><main></main>')
  await owner.loadFile(host)
  const files=new Map([
    ['报告.htm','<!doctype html><meta charset=utf-8><link rel="stylesheet" href="assets/配色.css"><p>静态报告</p><script>document.documentElement.style.background="red"</script>'],
    ['assets/配色.css','html {background:rgb(22,125,64)}'],
  ])
  const reads=[]
  const lifetime=new AbortController()
  const result=preview.createHtmlPreview(owner.webContents,{entry:'报告.htm',lifetime:lifetime.signal,read:async(name)=>{
    reads.push(name)
    if(!files.has(name))throw Error('文件不存在')
    return Buffer.from(files.get(name))
  }})
  const isolated=session.fromPartition(result.partition)
  assert.ok(!result.partition.startsWith('persist:'))
  assert.notEqual(isolated,session.fromPartition('persist:ttmux-browser'))
  const id=await owner.webContents.executeJavaScript(`new Promise((resolve,reject)=>{
    const v=document.createElement('webview');v.partition=${JSON.stringify(result.partition)};v.src=${JSON.stringify(result.url)};
    v.addEventListener('did-finish-load',()=>resolve(v.getWebContentsId()),{once:true});
    v.addEventListener('did-fail-load',e=>reject(Error(e.errorDescription)),{once:true});document.querySelector('main').append(v);
  })`)
  const guest=webContents.fromId(id)
  assert.ok(guest && guest.session===isolated)
  assert.ok(reads.includes('报告.htm') && reads.includes('assets/配色.css'),JSON.stringify(reads))
  const image=await guest.capturePage(undefined,{stayHidden:true})
  assert.ok(!image.isEmpty(),'页面未绘制')
  const rgba=image.resize({width:1,height:1}).toBitmap()
  assert.ok(rgba[1]>rgba[0] && rgba[1]>rgba[2],`相对样式应将背景设为绿色: ${Array.from(rgba)}`)
  lifetime.abort()
  preview.releaseHtmlPreview(owner.webContents,result.id)
  assert.equal(await isolated.protocol.isProtocolHandled('ttmux-preview'),false)
  fs.writeFileSync(path.join(temp,'verified-single.json'),JSON.stringify({reads}))
  owner.destroy()
  console.log('PASS Electron 静态预览：中文相对样式、隔离分区、脚本禁用及撤销')
  app.exit(0)
}
run().catch(err=>{console.error(err);app.exit(1)})
