import React, {useState} from 'react'
import {createRoot} from 'react-dom/client'
import WorkspaceBrowser from '../src/renderer/components/WorkspaceBrowser'
import type {PaneInfo} from '../src/renderer/App'
import '../src/renderer/styles.css'
import '@xterm/xterm/css/xterm.css'
import '../src/renderer/components/TerminalWorkbench.css'
import '../src/renderer/macos.css'

type Bridge = {capture:()=>Promise<void>;click:(p:{x:number;y:number})=>Promise<void>;tab:()=>Promise<void>;resize:(w:number)=>Promise<void>;popup:(id:number)=>Promise<void>;preview:(entry:string)=>Promise<{id:string;partition:string;url:string}>;release:(id:string)=>Promise<void>;onOpenTab:(fn:(p:{guestId:number;url:string})=>void)=>()=>void}
const host=(window as unknown as {fixtureBridge:Bridge}).fixtureBridge
const noop=()=>{}, subscribe=()=>noop
const unexpected:string[]=[]
const errors:string[]=[]
window.addEventListener('error',e=>errors.push(e.error?.stack || e.message))
window.addEventListener('unhandledrejection',e=>errors.push(String(e.reason?.stack || e.reason)))
const forbidden=(name:string)=>(..._:unknown[])=>{unexpected.push(name);throw Error('Unexpected fixture call: '+name)}
const root='/fixture/project', base='https://fixture.invalid/'
const pane=(id:number)=>({id,ptyId:id,type:'terminal',title:`Fixture ${id}`,cwd:root,remote:{host:`host-${id}.invalid`,root,session:'tmux-fixture',identity:`identity-${id}`,claudeSessionId:`session-${id}`},remoteStatus:{phase:'connected',identity:`identity-${id}`,clientToken:`token-${id}`}} as PaneInfo)
const panes=new Map([1,2].map(id=>[id,pane(id)] as const))
function history(id:number) {
  let n=0
  const evt=(kind:string,text:string,other={})=>({id:`${id}-${++n}`,kind,text,cwd:root,time:new Date(1700000000000+n*1000).toISOString(),...other})
  const events=[]
  for(let i=0;i<18;i++)events.push(evt('user',`Earlier ${i}`),evt('assistant',`Fixture history ${i}.`),evt('end',''))
  events.push(evt('user','Review the delivery.'),evt('thinking','Reviewing files.'),evt('agent','',{agent:{key:'agent-one',record:'spawn',name:'Fixture reader',phase:'running',task:`Review [agent link](${base}agent).`}}),evt('assistant',`[First](${base}${id}/one) and [Second](${base}${id}/two) and [anchor](#local).\n\n[Line](./report.html#L2) · [Report](./report.html) · [Late](./late.html) · [Closed](./closed.html) · [Text](./notes.txt)`),evt('end',''))
  events.push(evt('user','A later turn.'),evt('assistant','Ready.'),evt('end',''))
  return events
}
let pending:undefined|(()=>void)
let subscriptions=0
const releases=new Set<string>(), issued:string[]=[]
const reads:string[]=[]
const mocks={
  browser:{onOpenTab:host.onOpenTab,previewRemote:async(id:number,key:string,path:string)=>{check(key===`key-${id}`,'wrong source directory');const lease=await host.preview(path);issued.push(lease.id);if(path==='late.html'||path==='closed.html')await new Promise<void>(r=>pending=r);return lease},releasePreview:async(id:string)=>{await host.release(id);releases.add(id)}},
  remote:{directory:async(id:number)=>({host:`host-${id}.invalid`,connection:`token-${id}`,key:`key-${id}`,root,cwd:root}),transcript:async(id:number,_identity:string,offset:number)=>({identity:`log-${id}`,offset:1000,before:0,reset:!offset,complete:true,more:false,events:offset?[]:history(id)}),onDirectoryChanged:subscribe,onProgress:subscribe,cancel:async()=>{},files:async(id:number,key:string,_request:string,op:string,path:string)=>{check(key===`key-${id}`,'file key mismatched');reads.push(`${op}:${path}`);if(op==='exists-batch')return {exists:Object.fromEntries(JSON.parse(path).map((item:{key:string;paths:string[]})=>[item.key,item.paths.some(p=>['report.html','late.html','closed.html','notes.txt'].includes(p))]))};if(op==='inspect')return {kind:'file',size:85};if(op==='list')return {entries:[],more:false};if(op==='preview')return `fixture-cache/${path}`;throw Error('Unexpected file operation '+op)}},
  fs:{readFile:async()=>'<html>\n<p>Fixture source</p>\n</html>'},pty:{onData:()=>{++subscriptions;return noop},write:forbidden('pty.write'),kill:forbidden('pty.kill'),create:forbidden('pty.create'),resize:noop,submitMessageDetailed:forbidden('pty.submit')},claude:{onUpdate:subscribe,state:async()=>null},workbench:{progress:subscribe},url:{openExternal:forbidden('url.openExternal')},config:{load:async()=>({})},
}
Object.assign(window,{ttmux:mocks})
function Fixture(){
  const [active,setActive]=useState(1),[a,setA]=useState(true)
  return <div className="terminal-shell" style={{height:'100vh',display:'flex',flexDirection:'column'}}>
    <nav>{[1,2].map(id=><button type="button" key={id} id={'switch-'+id} onClick={()=>setActive(id)}>Workspace {id} </button>)} <button id="close-source" onClick={()=>{setActive(2);setA(false)}}>Close workspace 1</button></nav>
    <main style={{display:'flex',flex:'1',position:'relative',minHeight:0}}>{(a?[1,2]:[2]).map(id=><section key={id} id={'ws'+id} style={{position:'absolute',inset:0,display:active===id?'flex':'none'}}><WorkspaceBrowser node={{type:'leaf',paneId:id}} panes={panes} activePaneId={id} onFocus={noop} onNotification={noop} isSinglePane visible={active===id} sessionHeading={'Fixture '+id}/></section>)}</main>
  </div>
}
function check(value:unknown,message:string):asserts value{if(!value)throw Error(message)}
const pause=(ms:number)=>new Promise<void>(r=>setTimeout(r,ms))
async function until<T>(fn:()=>T,label:string){const end=Date.now()+6000;while(Date.now()<end){if(errors.length)throw Error(errors.join('\n'));const result=fn();if(result)return result;await pause(25)}throw Error('Timed out: '+label+'; workspace: '+document.querySelector('#ws1')?.textContent?.slice(-850))}
const sel=<T extends HTMLElement=HTMLElement>(s:string)=>document.querySelector<T>(s)
const btn=(name:string,ws=1)=>sel<HTMLButtonElement>(`#ws${ws} [aria-label="${name}"]`)
const dock=(ws=1)=>sel<HTMLElement>(`#ws${ws} .workspace-browser-dock`)
const tabs=(ws=1)=>[...document.querySelectorAll<HTMLButtonElement>(`#ws${ws} .workspace-browser-dock button[aria-pressed]`)]
const address=(ws=1)=>btn('网址',ws) as unknown as HTMLInputElement|null
const link=(suffix:string,ws=1)=>sel<HTMLAnchorElement>(`#ws${ws} a[href="${base}${suffix}"]`)
const draft=()=>sel<HTMLTextAreaElement>('#ws1 textarea[aria-label="CLI 对话输入框"]')!
async function click(el:HTMLElement|null|undefined){check(el,'Missing click target');el.scrollIntoView({block:'center',inline:'nearest'});await new Promise(requestAnimationFrame);const r=el.getBoundingClientRect(),x=Math.floor(r.left+r.width/2),y=Math.floor(r.top+r.height/2);check(el===document.elementFromPoint(x,y)||el.contains(document.elementFromPoint(x,y)),`Click target obscured: ${el.outerHTML.slice(0,180)} at ${x},${y} by ${document.elementFromPoint(x,y)?.outerHTML.slice(0,140)}`);await host.click({x,y});await pause(30)}
function text(value:string){const el=draft();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}))}
const returns=(ws=1)=>sel<HTMLButtonElement>(`#ws${ws} .workspace-browser-dock header button`)
const file=(name:string)=>[...document.querySelectorAll<HTMLButtonElement>('#ws1 .chat-path-inline')].find(b=>b.textContent?.includes(name)||b.title===name)
async function layout(width:number){await host.resize(width);await until(()=>innerWidth===width,'resize to '+width);const row=sel('#ws1 .chat-thread-bar')!;const buttons=[...row.querySelectorAll<HTMLButtonElement>('.chat-search button')];check(buttons.length===5,'expected five toolbar buttons');const labels=buttons.map(b=>b.ariaLabel).join('|');check(/子智能体\|.*工作细节\|刷新会话记录\|查找会话内容\|打开内置浏览器$/.test(labels),'unexpected order '+labels);const boxes=buttons.map(node=>node.getBoundingClientRect());const right=row.getBoundingClientRect().right-boxes[4].right;check(right>=0&&right<32,'right inset '+right);for(const [i,r] of boxes.entries()){check(r.width===28&&r.height===28,'wrong button size');if(i)check(Math.abs(r.left-boxes[i-1].right-4)<1,'tool gap');check(buttons[i].contains(document.elementFromPoint(r.x+14,r.y+14)),'button clipped')}console.log(`PASS ${width}px toolbar: five 28px buttons, 4px gaps, right inset ${right}px`)}
async function run(){
  createRoot(document.getElementById('root')!).render(<Fixture/>)
  await until(()=>link('1/one')&&sel('#ws1 .chat-agent-toggle'),'load source history')
  await layout(1200)
  const search=btn('查找会话内容')!, globe=btn('打开内置浏览器')!
  search.focus();await host.tab();await until(()=>document.activeElement===globe,'keyboard tab from search to globe')
  await click(search);await until(()=>btn('搜索当前对话'),'expanded search');check(btn('搜索当前对话')!.getBoundingClientRect().top>=globe.getBoundingClientRect().bottom,'search overlaps toolbar');await click(btn('关闭查找'))
  const historyBody=sel('#ws1 .chat-inner')!
  check(!historyBody.textContent?.includes('Fixture history 0.'),'mounted all old turns at startup')
  await click(sel('#ws1 .chat-history-prev button'))
  await until(()=>historyBody.textContent?.includes('Fixture history 8.'),'expand local history')
  await click(search)
  const find=await until(()=>btn('搜索当前对话') as HTMLInputElement|null,'search old turns')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(find,'Fixture history 0.')
  find.dispatchEvent(new Event('input',{bubbles:true}))
  await until(()=>sel('#ws1 [data-match=true]')?.textContent?.includes('Fixture history 0.'),'reveal hidden search result')
  await click(btn('关闭查找'))
  console.log('PASS incremental local history and search beyond mounted turns')
  text('fixture queued message');await pause(20);draft().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));const queue=await until(()=>sel('#ws1 [data-pending-message]'),'composer created pending queue');check(queue.textContent?.includes('fixture queued message'),'queue text missing');text('fixture unsent draft');await pause(20)
  const input=draft(),scroller=sel('#ws1 .chat-scroll')!, terminal=sel('#ws1 .xterm')!, initialSubs=subscriptions
  check(terminal&&scroller.scrollHeight>scroller.clientHeight+300,'initial terminal and scroll history')
  scroller.dispatchEvent(new WheelEvent('wheel',{deltaY:-320,bubbles:true}));scroller.scrollTop=100;scroller.dispatchEvent(new Event('scroll'));await pause(80);const position=scroller.scrollTop
  await click(globe);await until(()=>dock()&&!dock()!.hidden,'open dock');check(getComputedStyle(dock()!).position==='relative','wide preview should be side by side');check(sel('#ws1 .workspace-session-tree')!.getBoundingClientRect().right<=dock()!.getBoundingClientRect().left+1,'overlap on wide screen');check(tabs().length===1,'manual entry creates only one blank tab')
  await click(returns());await until(()=>dock()!.hidden,'return to source');check(draft()===input&&input.value==='fixture unsent draft','draft or input remounted');check(sel('#ws1 [data-pending-message]')===queue&&queue.textContent?.includes('fixture queued message'),'pending queue lost');check(sel('#ws1 .xterm')===terminal&&subscriptions===initialSubs,'terminal reattached');check(scroller===sel('#ws1 .chat-scroll')&&Math.abs(scroller.scrollTop-position)<4,`scroll moved ${position} -> ${scroller.scrollTop}`);console.log('PASS first open and return preserve draft, waiting queue, terminal instance and historical scroll position')
  await layout(440);await click(search);await until(()=>btn('搜索当前对话'),'narrow expanded search');check(btn('搜索当前对话')!.getBoundingClientRect().right<=innerWidth,'narrow search clipped');await click(btn('关闭查找'));await click(globe);await until(()=>!dock()!.hidden&&getComputedStyle(dock()!).position==='absolute','narrow overlay');check(Math.abs(dock()!.getBoundingClientRect().width-440)<2,'overlay width');await click(returns());check(input.value==='fixture unsent draft'&&draft()===input,'narrow lost draft');await layout(1200)
  await click(link('1/one'));await until(()=>address()?.value===base+'1/one','first web tab');await click(link('1/two'));await until(()=>tabs().length===2&&address()?.value===base+'1/two','second web tab');await click(link('1/one'));await until(()=>tabs().length===2&&address()?.value===base+'1/one','selected existing first tab');await click(returns());await click(globe);check(tabs().length===2&&address()?.value===base+'1/one','manual reveal replaced page');await click(returns());await click(sel('#ws1 .chat-footnote-link'));check(dock()!.hidden&&tabs().length===2,'fragment opened browser');console.log('PASS web links open/reselect tabs; manual entry and page anchors preserve them')
  await click(sel('#switch-2'));await until(()=>link('2/one',2)&&sel('#ws2 .chat-deliveries'),'second workspace with delivery list')
  // 文件校验会插入交付清单。待 ResizeObserver 完成底部跟随后再用屏幕坐标点击。
  await new Promise(requestAnimationFrame)
  await new Promise(requestAnimationFrame)
  await click(link('2/one',2));await until(()=>address(2)?.value===base+'2/one'&&tabs(2).length===1,'isolated second workspace');const guest=await until(()=>{const v=sel('#ws2 webview') as Electron.WebviewTag|null;try{return v?.getTitle()==='Fixture /2/one'&&v.getWebContentsId()}catch{return false}},'second guest loaded offline HTTPS fixture');await host.popup(guest);await until(()=>address(2)?.value===base+'popup'&&tabs(2).length===2,'popup delivered to owning guest');check(tabs(1).length===2,'popup duplicated in background workspace');console.log('PASS actual guest popup routed once and only to its workspace')
  await click(returns(2));await click(sel('#ws2 .chat-agent-toggle'));await click(await until(()=>sel('#ws2 .agent-row'),'child agent list'));await click(await until(()=>link('agent',2),'child agent markdown link'));await until(()=>address(2)?.value===base+'agent'&&tabs(2).length===3,'child agent web link');await click(await until(()=>sel<HTMLButtonElement>('#ws2 .workspace-browser-dock button[aria-pressed="true"]')?.parentElement?.querySelector<HTMLButtonElement>('button[aria-label^="关闭标签"]'),'active child tab close'));await until(()=>address(2)?.value===base+'popup'&&tabs(2).length===2,'restored popup tab');console.log('PASS child agent markdown opens its own workspace tab')
  await click(sel('#switch-1'));await click(file('Report'));await until(()=>btn('静态 HTML 预览')&&tabs().length===3,'HTML delivery tab');await until(()=>{const v=sel('#ws1 webview[partition^="ttmux-preview-"]') as Electron.WebviewTag|null;try{return v?.getURL()?.startsWith('ttmux-preview://')&&!v.isLoading()&&v.getTitle()==='Fixture report'}catch{return false}},'HTML guest loaded');await host.capture();
  const deliveryList=await until(()=>file('Report')?.closest('.chat-turn')?.querySelector<HTMLDetailsElement>('details.chat-deliveries'),'report turn delivery list')
  await click(deliveryList.querySelector('summary'))
  const deliveryButtons=[...deliveryList.querySelectorAll<HTMLButtonElement>('button.chat-path')]
  const reportButton=deliveryButtons.find(b=>b.title==='report.html')
  check(reportButton,'No report delivery button: '+JSON.stringify(deliveryButtons.map(b=>({title:b.title,text:b.textContent}))))
  await click(reportButton);await until(()=>issued.length===2&&releases.has(issued[1]),'duplicate preview released');check(tabs().length===3,'duplicate html tab');await click([...dock()!.querySelectorAll('button')].find(b=>b.textContent==='查看源码'));await until(()=>dock()!.hidden&&btn('文件预览')&&reads.includes('preview:report.html')&&btn('文件预览')?.textContent?.includes('Fixture source'),'source inspector rendered delivery code');await click(btn('关闭预览'))
  await click(file('Text'));await until(()=>btn('文件预览')&&reads.includes('preview:notes.txt'),'ordinary file inspector');check(dock()!.hidden,'text file opened browser');await click(btn('关闭预览'));await click(file('Line'));await until(()=>btn('文件预览')?.querySelector('[data-source-line="2"][data-target="true"]')?.textContent?.includes('Fixture source'),'HTML source focused on line 2');check(dock()!.hidden&&issued.length===2,'line reference allocated HTML');await click(btn('关闭预览'));console.log('PASS HTML rendered in separate guest; duplicate release, source, ordinary file and line semantics')
  await click(file('Late'));await until(()=>pending,'pending file lookup');await click(sel('#switch-2'));pending!();pending=undefined;await until(()=>tabs(1).some(b=>b.title==='late.html'),'background delivery opened in source workspace');check(address(2)?.value===base+'popup'&&tabs(2).length===2,'late delivery stole active workspace');await click(sel('#switch-1'));await click(returns());await click(file('Closed'));await until(()=>pending,'pending delivery before close');await click(sel('#close-source'));pending!();pending=undefined;await until(()=>releases.has(issued.at(-1)!)&&issued.every(id=>releases.has(id)),'source close released open and pending leases');check(tabs(2).length===2&&address(2)?.value===base+'popup','delivery leaked into survivor');check(!unexpected.length,'unexpected native operations '+unexpected);check(!errors.length,errors.join('\n'));console.log('PASS pending HTML completes in original workspace or releases on close; zero terminal writes, spawns or external opens');return 'passed'
}
Object.assign(window,{browserWorkspaceResult:run()})
