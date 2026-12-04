import {mkdtemp, mkdir, writeFile, appendFile, rm} from 'node:fs/promises'
import {join} from 'node:path'
import {describe, it, expect, vi, beforeEach, afterEach} from 'vitest'

const fixture=vi.hoisted(()=>({
  home:'', temp:'', handlers:new Map<string,(...args:any[])=>any>(),
  windows:[] as any[], notices:vi.fn(), approvals:vi.fn(), quit:[] as (()=>void)[],
}))
vi.mock('os',async original=>{
  const os=await original<typeof import('os')>()
  return {...os,homedir:()=>fixture.home,tmpdir:()=>fixture.temp}
})
vi.mock('electron',()=>({
  app:{on:(_name:string,callback:()=>void)=>fixture.quit.push(callback)},
  ipcMain:{handle:(name:string,handler:(...args:any[])=>any)=>fixture.handlers.set(name,handler)},
  BrowserWindow:{getAllWindows:()=>fixture.windows},
}))
vi.mock('../src/main/floatingBall',()=>({
  clearPendingApprovals:fixture.approvals,pushBallEvent:fixture.notices,getFloatingBallWindow:()=>null,
}))
import {setupClaudeMonitorIPC,type ClaudeState} from '../src/main/claudeMonitor'

const actualOs=await vi.importActual<typeof import('os')>('os')
const invoke=(name:string,...args:any[])=>fixture.handlers.get('claude:'+name)!({},...args)
const state=(id:number):ClaudeState|null=>invoke('state',id)
const tick=()=>vi.advanceTimersByTime(1000)
const pause=()=>new Promise(resolve=>setTimeout(resolve,15))
async function eventually(check:()=>void){
  for(let at=0;at<100;at++){
    try {check();return}catch(error){if(at===99)throw error}
    await pause()
  }
}
const row=(type:string,message:object)=>JSON.stringify({type,message})+'\n'
const assistant=(request:string,content:unknown[]=[])=>row('assistant',{
  id:request,model:'claude-qa',content,usage:{input_tokens:21,output_tokens:5},
})
const remote=(kind:string,ts:number)=>JSON.stringify({v:1,kind,sid:'远端夹具',host:'remote.invalid',
  cwd:'/tmp/fixture',ts,sample_ts:ts,ctx:{used_pct:0}})

describe('Claude 主进程轮询和状态推送',()=>{
  beforeEach(async()=>{
    vi.useFakeTimers({toFake:['Date','setInterval','clearInterval']})
    fixture.home=await mkdtemp(join(actualOs.tmpdir(),'ttmux-monitor-test-'))
    fixture.temp=fixture.home
    fixture.windows=[]
    fixture.notices.mockClear()
    fixture.approvals.mockClear()
    setupClaudeMonitorIPC()
  })
  afterEach(async()=>{
    for(const close of fixture.quit.splice(0))close()
    vi.useRealTimers()
    await rm(fixture.home,{recursive:true,force:true,maxRetries:5,retryDelay:50})
  })

  async function localFile(cwd:string) {
    const folder=join(fixture.home,'.claude','projects',cwd.replace(/[^A-Za-z0-9.]/g,'-'))
    await mkdir(folder,{recursive:true})
    const file=join(folder,'older-local.jsonl')
    await writeFile(file,assistant('历史'))
    vi.setSystemTime(Date.now()+1000)
    return file
  }

  it('异步接收本机新增字节，跨分段保留 UTF-8，历史用量不计入，通知只触发一次',async()=>{
    const cwd=join(fixture.home,'project')
    const file=await localFile(cwd)
    expect(invoke('bind',1,cwd).sessionId).toBeNull()
    await eventually(()=>expect(state(1)).toMatchObject({sessionId:'older-local',model:'claude-qa',outputTokens:0}))
    await appendFile(file,row('user',{content:'测试'}))
    tick()
    await eventually(()=>expect(state(1)?.isWorking).toBe(true))
    tick()
    expect(fixture.approvals).toHaveBeenCalledOnce()
    const line=Buffer.from(assistant('新请求',[{type:'tool_use',name:'TodoWrite',input:{todos:[{content:'中文',status:'completed'}]}}]))
    const split=line.indexOf(Buffer.from('中文'))+1
    await appendFile(file,line.subarray(0,split))
    tick()
    await pause()
    expect(state(1)).toMatchObject({isWorking:true,outputTokens:0})
    // 这是完整记录的后半及工具结束，不重新提交已消费的前半。
    await appendFile(file,Buffer.concat([line.subarray(split),Buffer.from(row('user',{content:[{type:'tool_result'}]})+assistant('结束'))]))
    tick()
    await eventually(()=>expect(state(1)).toMatchObject({isWorking:false,outputTokens:10,todos:[{content:'中文',status:'completed'}]}))
    tick()
    tick()
    expect(fixture.notices).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({paneId:1,type:'done',title:'任务全部完成'}))
  })

  it('无目录无法认领全局历史，已开始的本机读取不能覆盖之后收到的远端会话',async()=>{
    const cwd=join(fixture.home,'项目')
    await localFile(cwd)
    invoke('bind',1,'')
    invoke('bind',2,cwd)
    invoke('ingest',2,remote('status',1))
    await pause()
    tick()
    expect(state(1)?.sessionId).toBeNull()
    expect(state(2)).toMatchObject({source:'remote',host:'remote.invalid',hookUsedPercentage:0})
    expect(invoke('rescan',2)).toMatchObject({source:'remote',hookUsedPercentage:0})
  })

  it('相同快照不重复广播，后来打开的窗口能补收，解绑有且只有一次清空',()=>{
    function window(url:string){
      const send=vi.fn()
      return {isDestroyed:()=>false,webContents:{isDestroyed:()=>false,getURL:()=>url,send}}
    }
    const main=window('file:///fixture/index.html')
    const other=window('file:///fixture/dialog.html')
    fixture.windows.push(main,other)
    invoke('ingest',3,remote('prompt',2))
    invoke('ingest',3,remote('stop',3))
    expect(fixture.notices).toHaveBeenCalledOnce()
    expect(fixture.approvals).not.toHaveBeenCalled()
    tick();tick();tick()
    expect(main.webContents.send).toHaveBeenCalledOnce()
    expect(other.webContents.send).not.toHaveBeenCalled()
    const opened=window('file:///fixture/index.html')
    fixture.windows.push(opened)
    tick()
    expect(opened.webContents.send).toHaveBeenCalledOnce()
    invoke('unbind',3)
    tick();tick()
    expect(opened.webContents.send).toHaveBeenCalledTimes(2)
    expect(opened.webContents.send).toHaveBeenLastCalledWith('claude:update',{})
    expect(fixture.notices).toHaveBeenCalledOnce()
  })
})

