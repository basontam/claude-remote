import React from 'react'
import { createRoot } from 'react-dom/client'
import TerminalPane from '../src/renderer/components/TerminalPane'
import type { PaneInfo } from '../src/renderer/App'
import type { ControlTarget } from '../src/shared/sessionControls'
import '../src/renderer/styles.css'
import '@xterm/xterm/css/xterm.css'
import '../src/renderer/components/TerminalWorkbench.css'
import '../src/renderer/macos.css'

const host = (window as any).fixtureBridge
const noop = () => {}, subscribe = () => noop
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const query = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector)
const card = () => query('.terminal-prompt-card')
const input = () => query<HTMLInputElement>('.terminal-prompt-free-input')
const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.terminal-prompt-option'))
const errors: string[] = [], sizes: number[][] = [], keys: string[] = []
window.addEventListener('error', e => errors.push(e.error?.stack || e.message))
window.addEventListener('unhandledrejection', e => errors.push(String(e.reason)))
function check(value: unknown, message: string): asserts value { if (!value) throw Error(message) }
async function until<T>(read: () => T, message: string) {
  const deadline = Date.now() + 5000
  do { check(!errors.length, errors.join('\n')); const value = read(); if (value) return value; await pause(16) } while (Date.now() < deadline)
  throw Error(`${message}; writes=${JSON.stringify(keys)}; token=${token}; card=${card()?.innerText.slice(-130)}`)
}
async function click(el: HTMLElement) {
  el.scrollIntoView({ block: 'nearest' }); await new Promise(requestAnimationFrame)
  const r = el.getBoundingClientRect(), x = Math.floor(r.x + r.width / 2), y = Math.floor(r.y + r.height / 2)
  check(el.contains(document.elementFromPoint(x,y)), 'Click target obscured: '+el.className)
  await host.click({x,y})
}
const key = (el: HTMLElement, key: string) => el.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles:true, cancelable:true}))
type Emit = (id: number, text: string, token: string) => void
const listeners = new Set<Emit>()
let emit: Emit
let token = 'fixture-A', connected = true, reactToKey = (_key: string) => {}
const source = '/fixture/project'
Object.assign(window, {ttmux: {
  pty: {onData: (cb: typeof emit) => { listeners.add(cb); emit = cb; return ()=>listeners.delete(cb) }, resize: (_id: number, cols: number, rows: number) => sizes.push([cols, rows]),
    write: () => { throw Error('Unexpected unguarded PTY write') },
    writePromptKey: async (target: ControlTarget, data: string) => {
      check(connected && target.id===1 && target.sid==='fixture-session' && target.identity==='fixture-identity' && target.token===token, 'stale write reached IPC')
      keys.push(data); reactToKey(data); return true
    }},
  config:{load:async()=>({})}, claude:{onUpdate:subscribe,state:async()=>null}, workbench:{progress:subscribe},
  remote:{directory:async()=>({connection:token,host:'fixture.invalid',key:'fixture-dir',root:source,cwd:source}),
    transcript:async()=>({identity:'fixture-log',offset:0,before:0,reset:false,complete:true,more:false,events:[]}),
    onDirectoryChanged:subscribe,onProgress:subscribe,cancel:async()=>{}},
}})
const app = createRoot(document.getElementById('root')!)
function render() {
  const pane = {id:1,ptyId:1,type:'terminal',cwd:source,title:'Fixture',remote:{host:'fixture.invalid',root:source,session:'fixture',identity:'fixture-identity',claudeSessionId:'fixture-session'},remoteStatus:{phase:connected?'connected':'disconnected',clientToken:token,identity:'fixture-identity'}} as PaneInfo
  app.render(<div className="terminal-shell" style={{height:'100vh'}}><div id="chat-toolbar-slot"/><div id="pane" style={{height:'90%',position:'relative'}}><TerminalPane pane={pane}/></div></div>)
}
const names = ['Format','Style','Content','Length','Submit']
const title = (page: number) => `Which ${names[page]} should we use for this example?`
function frame(page = 0, selected = 0, echo = '', checked = false) {
  const tabs = names.map((s,i) => `${i===4?'✔':'☐'} ${page===i?'\x1b[7m'+s+'\x1b[27m':s}`).join('  ')
  const multi = page===2
  const labels = ['First choice', 'Second choice', echo || 'Type something.']
  return [`← ${tabs} →`, `│ ${title(page)}`, '', ...labels.map((s,i) => `${i===selected?'❯':' '} ${i+1}. ${multi?(i===1&&checked?'[x] ':'[ ] '):''}${s}`), '', `${multi?'Space to toggle · ':''}Enter to select · Esc to cancel`]
}
function paint(lines: string[], sourceToken = token) {
  for(const cb of listeners)cb(1, '\x1b[2J\x1b[H'+lines.join('\r\n'), sourceToken)
}
async function cycleConnection(next: string, isConnected = true) {
  token=next;connected=isConnected;render();await pause(25)
  paint(['reconnecting']);paint(frame());await pause(260);paint(frame())
}
function native() { const border='─'.repeat(sizes.at(-1)![0]-1); paint([border,'❯ ',border,'? for shortcuts\x1b[2;3H']) }
function setText(el: HTMLInputElement, value: string) { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(el,value); el.dispatchEvent(new Event('input',{bubbles:true})) }
function expectKeys(want: string[]) { check(JSON.stringify(keys)===JSON.stringify(want),`expected ${JSON.stringify(want)} got ${JSON.stringify(keys)}`); keys.length=0 }
async function confirmed(page = 0) {
  await until(()=>document.querySelector('.xterm-screen')?.textContent?.includes(title(page)) && card()?.querySelector('h3')?.textContent===title(page) && !buttons()[0]?.disabled && card(), 'confirmed page '+page)
  await pause(45); return card()!
}
async function verifySessionPickers() {
  const ops:string[]=[]
  let cold=false, switched=false, switchedBack=0
  Object.assign(window,{ttmuxSessionControls:async (_target:ControlTarget, request:{op:string;field?:string})=>{
    ops.push(request.op)
    const choices=request.field==='model'?['Opus','Sonnet']:['low','high']
    const view={exclusive:true,phase:'idle',nativeInput:'idle',model:switched && !switchedBack?'Sonnet':'Opus',mode:'plan',generation:'1',catalogScope:'a'.repeat(64)}
    if(request.op==='read') return switchedBack
      ? {view:{...view,modelSince:switchedBack,effort:'low',effortSampledAt:Date.now()}}
      : {view}
    if(request.op==='apply' && request.field==='model'){
      if(switched){
        switchedBack=Date.now()-100
        return {receipt:'Opus',model:'Opus',view:{...view,model:'Opus',modelSince:switchedBack,effort:'high',effortSampledAt:switchedBack-100}}
      }
      switched=true
      const now=Date.now()
      return {receipt:'Sonnet',model:'Sonnet',view:{...view,model:'Sonnet',modelSince:now-450,effort:'high',effortSampledAt:now-240}}
    }
    if(request.op==='catalog'){
      await pause(80)
      return cold ? {} : {lkgChoices:choices}
    }
    if(request.op==='open') return {menu:{choices,checked:switched?1:0,revision:'live-menu'}}
    if(request.op==='cancel') return {}
    return {reason:'unexpected '+request.op}
  }})
  token='picker-fixture';render();await pause(100);native()
  await until(()=>ops.includes('read'),'initial session read')
  for(const field of ['model','effort','model']){
    ops.length=0
    const trigger=await until(()=>query<HTMLButtonElement>('.session-'+field),'session control button')
    await click(trigger)
    await until(()=>query('.session-pop')?.innerText.includes(field==='model'?'Sonnet':'高'),'picker choices')
    check(ops.filter(op=>op==='open').length===(cold?1:0),'remote menu raced the local lookup: '+ops)
    await click(trigger)
    await until(()=>!query('.session-pop'),'picker dismissed')
    if(cold) await until(()=>ops.includes('cancel'),'cancel owned native menu')
    else check(!ops.includes('cancel'),'closing local menu sent remote input')
    if(field==='effort') cold=true
  }
  await click(query<HTMLButtonElement>('.session-model')!)
  const sonnet=await until(()=>Array.from(document.querySelectorAll<HTMLButtonElement>('.session-pop button')).find(b=>b.textContent?.includes('Sonnet')),'missing Sonnet')
  await click(sonnet)
  await until(()=>switched && query('.session-model')?.innerText.includes('Sonnet'),'missing model receipt')
  await until(()=>query('.session-effort')?.innerText==='高','valid effort in model receipt was dropped')
  await click(query<HTMLButtonElement>('.session-model')!)
  const opus=await until(()=>Array.from(document.querySelectorAll<HTMLButtonElement>('.session-pop button')).find(b=>b.textContent?.includes('Opus')),'missing Opus')
  await click(opus)
  await until(()=>switchedBack && query('.session-effort')?.innerText==='待确认','stale effort reused after model change')
  ops.length=0
  await until(()=>query('.session-effort')?.innerText==='低','late effort was not refreshed')
  check(ops.join(',')==='read','late effort should only require one read: '+ops)
  console.log('PASS local model/effort choices, cold menu and inline effort via composer')
}

async function run() {
  render(); await until(()=>sizes.length && emit,'initial PTY size'); await pause(200)
  const baseline = sizes.length, initial = sizes.at(-1)!, draft = 'Example answer'
  let mounts=0
  const countCards=(n:Node)=>n instanceof Element ? Number(n.matches('.terminal-prompt-card'))+n.querySelectorAll('.terminal-prompt-card').length : 0
  const observer = new MutationObserver(changes=>{for(const c of changes) for(const n of c.addedNodes) mounts+=countCards(n)})
  observer.observe(document.getElementById('root')!,{childList:true,subtree:true})
  paint(frame()); const first=await confirmed(), editor=input()!
  await click(editor); setText(editor,draft); await host.capture()
  for(let i=0;i<3;i++) {
    paint(frame().slice(0,2)); await until(()=>first.ariaBusy==='true','disabled on partial screen')
    buttons()[0].click(); key(first,'ArrowRight'); key(editor,'Escape'); key(editor,'Enter'); await pause(260)
    check(card()===first && input()===editor && document.activeElement===editor && editor.value===draft,
      'partial redraw replaced node, draft or focus')
    paint(frame()); await confirmed(); check(document.activeElement===editor && input()===editor,'focus lost on resume')
  }
  check(mounts===1,'card mounted '+mounts+' times'); observer.disconnect(); expectKeys([])
  native(); await until(()=>!card(),'returned to native input'); await pause(160)
  check(sizes.length===baseline,'prompt opening/closing resized PTY '+JSON.stringify(sizes)); console.log(`PASS 3 redraws: 1 card mount, same input, draft and focus, zero writes and zero resizes (${initial.join('x')})`)
  const border='─'.repeat(initial[0]-1)
  const background=(hint:string)=>paint(['✻ Crunched for 1m 27s · done 10:36 PM · '+hint,border,'❯ ',border,'  ⏵⏵ bypass permissions on\x1b[3;3H'])
  background('2 local agents still running')
  await until(()=>query('.chat-background')?.innerText.includes('2 个子智能体运行中')&&query('.chat-live-work-bar'),'agent status without parent log')
  await click(query('.chat-agent-toggle')!)
  await until(()=>query('.agent-background')?.innerText.includes('2 个子智能体运行中'),'agent panel missing terminal count')
  background('1 task still running')
  await until(()=>query('.agent-background')?.innerText.includes('1 个后台任务运行中'),'nested task missing')
  background('2 tasks still running')
  await until(()=>query('.chat-background')?.innerText.includes('2 个后台任务运行中'),'changed task count missing')
  await click(query('.chat-agent-toggle')!)
  native()
  await until(()=>!query('.chat-background')&&!query('.chat-live-work-bar')&&!query('.chat-agent-dot'),'finished task still shown')
  expectKeys([])
  console.log('PASS terminal-only background work: header, live bar and agent panel update then clear without writes')
  const stream=(text:string)=>paint(['❯ 示例','● '+text,'\x1b[38;5;209m✻\x1b[0m Working…',border,'❯ ',border,'esc to interrupt'])
  await pause(70)
  stream('正在分析历史记录')
  await pause(80)
  const at=performance.now()
  stream('正在分析历史记录和本地缓存')
  await until(()=>query('.chat-live-preview')?.textContent?.includes('本地缓存'),'terminal streaming preview')
  console.log('PASS terminal growth to preview ms',Math.round(performance.now()-at))
  native(); await pause(120); expectKeys([])
  const pane=query('#pane')!; pane.style.height='70%'; await until(()=>sizes.at(-1)![1]<initial[1],'pane height resized rows'); const smaller=sizes.at(-1)!.slice()
  paint(frame()); await confirmed(); await click(query('.terminal-prompt-link')!); await until(()=>query('[data-native-cli=true]'),'raw mode'); await pause(120)
  pane.style.height='90%'; await until(()=>sizes.at(-1)![1]>smaller[1],'raw height resized rows'); await click(query<HTMLButtonElement>('.chat-mode button')!); await confirmed(); console.log('PASS pane and raw terminal still resize')
  let sel=0
  reactToKey=data=>{if(data==='\x1b[B'){sel++;paint(frame(0,sel))}else if(data==='\r') native()}
  await click(buttons()[1]); await until(()=>!card(),'choice completed'); expectKeys(['\x1b[B','\r'])
  paint(frame(2)); await confirmed(2); reactToKey=data=>paint(frame(2,1,'',data===' ')); await click(buttons()[1]); await until(()=>buttons()[1]?.dataset.checked==='true','checked multiselect'); expectKeys(['\x1b[B',' ']); console.log('PASS normal choice and checkbox writes')
  paint(frame()); await confirmed(); sel=0
  reactToKey=data=>{if(data==='\x1b[B')paint(frame(0,++sel));else if(data===draft)paint(frame(0,sel,draft));else if(data==='\r')native()}
  setText(input()!,draft); await pause(35); key(input()!,'Enter'); key(input()!,'Enter'); await until(()=>!card(),'custom text submitted after echo'); expectKeys(['\x1b[B','\x1b[B',draft,'\r']); console.log('PASS custom answer echoed then submitted exactly once')
  paint(frame()); await confirmed(); let page=0; reactToKey=data=>{check(data==='\x1b[C','unexpected navigation');paint(frame(++page))}
  await click(document.querySelectorAll<HTMLButtonElement>('.terminal-prompt-tab')[3]); await confirmed(3); expectKeys(['\x1b[C','\x1b[C','\x1b[C']); console.log('PASS distant tab traversed with real intermediate screens')
  for (const actions of [
    ['❯ 1. Submit answers', '  2. Cancel', 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel'],
    ['❯ Submit answers', 'Enter to confirm · Esc to cancel'],
    ['Enter to submit · Esc to cancel'],
  ]) {
    paint(frame(3)); await confirmed(3)
    reactToKey=data=>{
      check(data==='\r','unexpected last question key')
      paint(['← ✔ Format  ✔ Style  ✔ Content  ✔ Length  \x1b[7m✔ Submit\x1b[27m →',
        'Review your answers', '  • Length → First choice', '', ...actions])
    }
    await click(buttons()[0])
    const submit=await until(()=>{
      const b=query<HTMLButtonElement>('.terminal-prompt-footer-actions .primary')
      return b && !b.disabled && b.textContent==='提交答案' && b
    },'missing review submit')
    check(card()?.innerText.includes('Length → First choice'),'missing answer summary')
    expectKeys(['\r'])
    reactToKey=data=>{check(data==='\r','unexpected submit key');native()}
    await click(submit); await until(()=>!card(),'review did not close'); expectKeys(['\r'])
  }
  console.log('PASS last answer → review → one explicit Enter for numbered, single-action and hint-only review pages')
  reactToKey=()=>{}; paint(frame()); await confirmed()
  for(const disconnect of [false,true]) {
    paint(frame()); await confirmed(); await pause(180); const old=token
    reactToKey=()=>{void cycleConnection(old+'B',!disconnect)}; await click(buttons()[1]); await until(()=>!card(),'source change cleared card'); await pause(230)
    expectKeys(['\x1b[B']); paint(frame(),old); await pause(260); expectKeys([])
    await cycleConnection(old+'C',true); await pause(80)
    if(disconnect) paint(frame()); await confirmed()
  }
  console.log('PASS direct connection replacement, disconnect and late old-token frames send no follow-up Enter')
  await verifySessionPickers()
  check(!errors.length,errors.join('\n')); return 'passed'
}
Object.assign(window,{terminalPromptResult:run()})
