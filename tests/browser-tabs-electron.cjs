const {app,BrowserWindow,session}=require('electron')
const fs=require('node:fs')
const path=require('node:path')
const assert=require('node:assert/strict')
const temp=process.env.TTMUX_TEST_USER_DATA
if(!temp)throw Error('请通过 tests/run-electron.cjs 提供临时用户目录')
app.setPath('userData',temp)
app.setPath('sessionData',temp)
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND')

app.whenReady().then(async()=>{
  const root=path.resolve(__dirname,'..')
  const {rolldown}=await import('rolldown')
  const entry=path.resolve(__dirname,'browser-tabs-fixture.jsx')
  const fixture=`import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import Pane from '../src/renderer/components/BrowserPane';
    const roots={},seq={},cbs=new Set();window.consumed=[];window.released=[];
    window.ttmux={browser:{onOpenTab(cb){cbs.add(cb);return ()=>cbs.delete(cb)},async releasePreview(id){released.push(id)}}};
    window.popup=(guestId,url)=>cbs.forEach(cb=>cb({guestId,url}));
    window.openIn=(name,...targets)=>{const root=roots[name]??=createRoot(document.getElementById(name));
      const requests=targets.map(target=>({seq:seq[name]=(seq[name]||0)+1,target}));
      flushSync(()=>root.render(<React.StrictMode><Pane url="about:blank" requests={requests} onConsumed={n=>consumed.push(name+n)}/></React.StrictMode>))};
    window.removePane=name=>roots[name].unmount();openIn('a');openIn('b');`
  const bundle=await rolldown({cwd:root,input:entry,platform:'browser',transform:{define:{'process.env.NODE_ENV':'"development"'},jsx:'react'},plugins:[{
    name:'browser-tabs-fixture',resolveId(id){if(path.resolve(id)===entry)return entry},load(id){if(path.resolve(id)===entry)return fixture},
  }]})
  try{await bundle.write({file:path.join(temp,'renderer.js'),format:'iife'})}finally{await bundle.close()}
  fs.writeFileSync(path.join(temp,'index.html'),'<meta charset=utf-8><div id="a"></div><div id="b"></div><script src="./renderer.js"></script>')
  await session.fromPartition('persist:ttmux-browser').protocol.handle('https',()=>new Response('<title>测试网页</title>',{headers:{'Content-Type':'text/html'}}))
  const win=new BrowserWindow({show:true,width:900,height:500,webPreferences:{webviewTag:true,nodeIntegration:false,contextIsolation:true,sandbox:true}})
  await win.loadFile(path.join(temp,'index.html'))
  const run=src=>win.webContents.executeJavaScript(src)
  const wait=async src=>{const end=Date.now()+8000;while(!await run(src)){if(Date.now()>end)throw Error('未就绪：'+src);await new Promise(resolve=>setTimeout(resolve,25))}}
  await wait(`document.querySelectorAll('webview').length===2`)
  await run(`openIn('a',{kind:'web',url:'https://fixture.invalid'},{kind:'web',url:'https://fixture.invalid/'},undefined)`)
  await wait(`document.querySelector('#a input').value==='https://fixture.invalid/' && document.querySelector('#a webview').getWebContentsId()>0`)
  assert.equal(await run(`document.querySelectorAll('#a webview').length`),1)
  assert.equal(await run(`document.activeElement===document.querySelector('#a input')`),true)
  await run(`const id=document.querySelector('#a webview').getWebContentsId();popup(id,'file:///forbidden');popup(id,'https://popup.invalid/')`)
  await wait(`document.querySelectorAll('#a webview').length===2`)
  assert.equal(await run(`document.querySelectorAll('#b webview').length`),1)
  await run(`window.target=id=>({kind:'html',identity:'file',title:'报告.htm',preview:{id,url:'about:blank',partition:'fixture-'+id},showSource:()=>window.sourceShown=true});openIn('a',target('first'),target('duplicate'));`)
  await wait(`document.querySelector('#a input').readOnly`)
  assert.deepEqual(await run(`released.slice()`),['duplicate'])
  assert.equal(await run(`const g=document.querySelector('#a webview[partition="fixture-first"]');g && !g.hasAttribute('allowpopups') && g.getAttribute('webpreferences').includes('javascript=no')`),true)
  await run(`Array.from(document.querySelectorAll('#a button')).find(b=>b.textContent==='查看源码').click()`)
  assert.equal(await run(`window.sourceShown`),true)
  await run(`document.querySelector('#a button[aria-label="关闭标签：报告.htm"]').click()`)
  await wait(`released.includes('first')`)
  await run(`openIn('b',target('last'));removePane('b')`)
  await wait(`released.includes('last')`)
  assert.deepEqual(await run(`released.slice()`),['duplicate','first','last'])
  win.destroy();console.log('Electron BrowserPane：批量去重、手动聚焦、弹窗隔离、源码入口和预览释放通过');app.exit(0)
}).catch(err=>{console.error(err);app.exit(1)})
