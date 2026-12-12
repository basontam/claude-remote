import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {pollConversation} from '../src/renderer/components/ConversationPolling'
import {mergeEvents,type ConversationEvent,type TranscriptPage} from '../src/shared/conversation'

function fixture(runningAgents?:()=>boolean){
  const document=Object.assign(new EventTarget(),{hidden:false})
  let data:(pty:number,chunk:string)=>void=()=>{}
  let update:(states:Record<number,any>)=>void=()=>{}
  let changed:(id:number,token:string)=>void=()=>{}
  const removeChange=vi.fn()
  const removeData=vi.fn(),removeStop=vi.fn()
  const window=Object.assign(new EventTarget(),{ttmux:{
    remote:{onTranscriptChanged:(cb:typeof changed)=>{changed=cb;return removeChange}},
    pty:{onData:(callback:typeof data)=>{data=callback;return removeData}},
    claude:{onUpdate:(callback:typeof update)=>{update=callback;return removeStop}},
  }})
  vi.stubGlobal('document',document)
  vi.stubGlobal('window',window)
  const empty:TranscriptPage={identity:'fixture',offset:12,reset:false,more:false,events:[]}
  const read=vi.fn<()=>Promise<TranscriptPage>>().mockResolvedValue(empty)
  const receive=vi.fn(), error=vi.fn()
  const poll=pollConversation({pty:9,pane:4,session:'fixture',connection:'linked'},read,receive,error,undefined,runningAgents)
  return {document,window,changed,removeChange,data:(pty:number,chunk:string)=>data(pty,chunk),update:(states:Record<number,any>)=>update(states),
    removeData,removeStop,read,receive,error,empty,...poll}
}

beforeEach(()=>vi.useFakeTimers())
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals()})

describe('会话增量轮询',()=>{
  it('只接受当前 PTY 和连接的落盘事件，40ms 合并，隐藏时仍跟进运行中的子代理',async()=>{
    let running=false
    const f=fixture(()=>running)
    await vi.advanceTimersByTimeAsync(0)
    f.changed(10,'linked')
    f.changed(9,'old')
    await vi.advanceTimersByTimeAsync(80)
    expect(f.read).toHaveBeenCalledTimes(1)
    f.document.hidden=true
    f.document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    const before=f.read.mock.calls.length
    for(let i=0;i<6;i++)f.changed(9,'linked')
    await vi.advanceTimersByTimeAsync(39)
    expect(f.read).toHaveBeenCalledTimes(before)
    await vi.advanceTimersByTimeAsync(1)
    expect(f.read).toHaveBeenCalledTimes(before+1)
    running=true
    f.changed(9,'linked')
    await vi.advanceTimersByTimeAsync(40)
    expect(f.read).toHaveBeenCalledTimes(before+2)
    f.stop()
    expect(f.removeChange).toHaveBeenCalledOnce()
  })
  it('初次读取后空闲停读，过滤其他终端和纯控制帧',async()=>{
    const f=fixture()
    await vi.advanceTimersByTimeAsync(60000)
    expect(f.read).toHaveBeenCalledTimes(1)
    f.data(10,'其他 PTY')
    f.data(9,'\x1b[2K\x1b]777;ttmux;usage;{}\x07')
    await vi.advanceTimersByTimeAsync(60000)
    expect(f.read).toHaveBeenCalledTimes(1)
    f.data(9,'当前 PTY 内容')
    await vi.advanceTimersByTimeAsync(100)
    expect(f.read).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(60000)
    expect(f.read).toHaveBeenCalledTimes(4)
    f.stop()
    expect(f.removeData).toHaveBeenCalledOnce()
    expect(f.removeStop).toHaveBeenCalledOnce()
  })

  it('只接受当前连接的新 hook，工具和轮末分别唤醒',async()=>{
    const f=fixture()
    await vi.advanceTimersByTimeAsync(1000)
    const phase={phase:'busy',phaseAt:5000,connection:'linked'}
    f.update({4:{sessionId:'other',remoteControl:phase}})
    f.update({4:{sessionId:'fixture',remoteControl:{...phase,connection:'old'}}})
    f.update({5:{sessionId:'fixture',remoteControl:phase}})
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.read).toHaveBeenCalledTimes(1)
    const tool={4:{sessionId:'fixture',remoteControl:phase}}
    f.update(tool)
    f.read.mockResolvedValueOnce({...f.empty,offset:40,events:[{kind:'start',id:'tool',cwd:'',text:'真实工具',time:''}]})
    await vi.advanceTimersByTimeAsync(50)
    expect(f.receive).toHaveBeenLastCalledWith(expect.objectContaining({offset:40}))
    for(let i=0;i<10;i++)f.data(9,'输出')
    await vi.advanceTimersByTimeAsync(349)
    expect(f.read).toHaveBeenCalledTimes(2)
    f.read.mockResolvedValueOnce({...f.empty,offset:80,events:[{kind:'end',id:'end',cwd:'',text:'',time:''}]})
    const stop={4:{sessionId:'fixture',remoteControl:{...phase,phase:'idle',phaseAt:6000}}}
    f.update(stop)
    await vi.advanceTimersByTimeAsync(1)
    expect(f.read).toHaveBeenCalledTimes(3)
    f.update(stop)
    f.update(tool)
    await vi.advanceTimersByTimeAsync(60000)
    expect(f.read).toHaveBeenCalledTimes(3)
    f.stop()
  })

  it('快速清空分页，隐藏时停读，回到前台立即继续',async()=>{
    const f=fixture()
    f.read.mockResolvedValueOnce({...f.empty,more:true})
    await vi.advanceTimersByTimeAsync(20)
    expect(f.read).toHaveBeenCalledTimes(2)
    f.document.hidden=true
    f.document.dispatchEvent(new Event('visibilitychange'))
    f.data(9,'后台终端输出')
    await vi.advanceTimersByTimeAsync(60000)
    expect(f.read).toHaveBeenCalledTimes(2)
    f.document.hidden=false
    f.document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.read).toHaveBeenCalledTimes(3)
    f.stop()
  })

  it('连续错误有限退避，新活动可重新唤醒',async()=>{
    const f=fixture()
    f.read.mockRejectedValue(Error('远端读取失败'))
    await vi.advanceTimersByTimeAsync(100000)
    expect(f.read).toHaveBeenCalledTimes(5)
    expect(f.error).toHaveBeenLastCalledWith('远端读取失败')
    f.data(9,'重试后的输出')
    await vi.advanceTimersByTimeAsync(100)
    expect(f.read).toHaveBeenCalledTimes(6)
    f.stop()
  })

  it('切换后丢弃迟到请求的响应',async()=>{
    const f=fixture()
    let resolve!:(page:TranscriptPage)=>void
    f.read.mockReturnValueOnce(new Promise(done=>{resolve=done}))
    await vi.advanceTimersByTimeAsync(0)
    f.stop()
    resolve({...f.empty,more:true})
    await vi.advanceTimersByTimeAsync(30000)
    expect(f.receive).not.toHaveBeenCalled()
    expect(f.read).toHaveBeenCalledTimes(1)
  })

  it('空页不遍历已加载的长历史，重置时仍清空',()=>{
    const visit=vi.fn(()=> 'cached')
    const history=[{get id(){return visit()}}] as ConversationEvent[]
    const page:TranscriptPage={identity:'fixture',offset:1,reset:false,more:false,events:[]}
    expect(mergeEvents(history,page)).toBe(history)
    expect(mergeEvents(history,{...page,reset:true})).toEqual([])
    expect(visit).not.toHaveBeenCalled()
  })
})
