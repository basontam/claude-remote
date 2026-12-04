// Run from harmonyos after building the desktop adapters.
import assert from 'node:assert/strict'
import {build} from 'esbuild'
async function load(file,plugins=[]) {
  const out=await build({entryPoints:[file],bundle:true,format:'esm',write:false,platform:'node',plugins,loader:{'.ets':'ts'}})
  return import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].contents).toString('base64'))
}
const {reconcileGuides}=await load('entry/src/main/ets/services/Outbox.ets',[{name:'native-test-imports',setup(b){
  b.onResolve({filter:/^@kit\./},args=>({path:args.path,namespace:'unit'}))
  b.onLoad({filter:/.*/,namespace:'unit'},()=>({contents:'export const cryptoFramework={},util={},image={},fileIo={},fileUri={},picker={},photoAccessHelper={};'}))
}}])
const waiting={id:'test',text:'use this result',guide:'written',log:'ledger',offset:100,process:'pane'}
const ack={id:'remote',text:waiting.text,history:'native_queued',logOffset:150,nativeQueue:{commandId:'native'}}
for(const [event,log,process] of [[{...ack,logOffset:99},'ledger','pane'],[ack,'other ledger','pane'],[ack,'ledger','other pane']])
  assert.equal(reconcileGuides([waiting],[event],log,process)[0],waiting)
const held=reconcileGuides([waiting],[ack],'ledger','pane')
assert.equal(held[0].guide,'accepted')
const consumed={...ack,history:'queued_command'}
assert.equal(reconcileGuides(held,[{...consumed,nativeQueue:{commandId:'other'}}],'ledger','pane'),held)
assert.deepEqual(reconcileGuides(held,[consumed],'ledger','pane'),[])
const {messageFiles,attachmentFiles,markdownBlocks}=await load('entry/src/main/ets/desktop/references.js')
const root='/opt/claude-code/workspace/mobile-test'
const refs=messageFiles('[打开](docs/guide.md#L42)\n\n```\nsecret.txt\n```',root,root)
assert.deepEqual(refs.map(({path,line})=>[path,line]),[['docs/guide.md',42]])
assert.deepEqual(markdownBlocks('[代码](details.ts#L2)',root+'/docs',root)[0].refs.map(({path,line})=>[path,line]),[['docs/details.ts',2]])
const mixedReply='产物：out/report_v1.pptx、out/report_v1.pdf，工程在 `project/pages/` 与 `src/`，运行 `./build.sh v2` 或 `./editor`，临界线 Re(s)=1/2 与 1/pˢ。'
const mixedRefs=messageFiles(mixedReply,root,root)
assert.deepEqual(attachmentFiles(mixedRefs).map(r=>r.path),['out/report_v1.pptx','out/report_v1.pdf'])
assert.ok(!mixedRefs.some(r=>r.path.includes('pˢ') || r.path.endsWith('/2') || r.path.includes('build.sh v2')))
const {conversationRows}=await load('entry/src/main/ets/desktop/interactions.js')
const records=[{kind:'user',id:'u',text:'question'},{kind:'thinking',id:'t',text:'process'},{kind:'assistant',id:'a',text:'answer'},{kind:'end',id:'e',text:''}]
assert.deepEqual(conversationRows(records,false,true,{}).map(x=>x.kind),['user','process','assistant'])
assert.deepEqual(conversationRows(records,true,true,{}),conversationRows(records,false,true,{}))
console.log('PASS guide receipts, file references, Markdown links and completed turn folding')

const attachmentSource=await build({entryPoints:['entry/src/main/ets/services/Attachments.ets'],bundle:true,format:'esm',platform:'node',write:false,loader:{'.ets':'ts'},plugins:[{name:'kit-stubs',setup(b){b.onResolve({filter:/^@kit\./},a=>({path:a.path,namespace:'stub'}));b.onLoad({filter:/.*/,namespace:'stub'},()=>({contents:'export const image={},util={},fileIo={},fileUri={},picker={},photoAccessHelper={};'}))}}]})
const {messageWithAttachments,attachmentMessage}=await import('data:text/javascript;base64,'+Buffer.from(attachmentSource.outputFiles[0].contents).toString('base64'))
const file={path:'/workspace/mobile-test/.tmp/test "image".png',name:'test "image".png',photo:true}
const body=messageWithAttachments('look here',[file]);const displayed=attachmentMessage(body,root,[file])
assert.equal(displayed.body,'look here');assert.deepEqual(displayed.files,[file])
assert.equal(attachmentMessage('"ordinary text"',root,[]).body,'"ordinary text"')
assert.equal(attachmentMessage(messageWithAttachments('',[file]),root,[file]).body,'')
console.log('PASS desktop attachment payload and compact display')

const {chatMarkdown}=await load('entry/src/main/ets/desktop/references.js')
const blocks=chatMarkdown('# 进度\n\n> **粗体**与 `code`\n\n1. 第一项\n2. [来源](docs/demo.md)\n\n| 项 | 值 |\n|---|---|\n| 数量 | 2 |\n\n~~~ts\nlet n = 2\n~~~',root,root)
assert.equal(blocks[0].kind,'heading')
assert.equal(blocks[1].quote,true)
assert.equal(blocks[1].runs[0].bold,true)
assert.equal(blocks[1].runs.at(-1).code,true)
assert.deepEqual(blocks.slice(2,4).map(b=>b.prefix),['1.','2.'])
assert.equal(blocks[3].runs[0].href,'docs/demo.md')
assert.equal(blocks[4].cells[1][1][0].text,'2')
assert.equal(blocks[5].runs.map(t=>t.text).join(''),'let n = 2')
const midTurn=[{kind:'user',id:'native:1',text:'原问题'},{kind:'thinking',id:'think',text:'过程'},
  {kind:'user',id:'native:2',text:'补充问题'},{kind:'assistant',id:'reply',text:'结论'},{kind:'end',id:'end',text:''}]
assert.deepEqual(conversationRows(midTurn,false,true,{}).filter(m=>m.kind==='user').map(m=>m.text),['原问题','补充问题'])
console.log('PASS chat Markdown blocks, styled spans and user prompts within folded work')

const command=(name)=>'<command-name>/'+name+'</command-name>'
const receipt=(body)=>'<local-command-stdout>'+body+'</local-command-stdout>'
const event=(id,text,extra={})=>({id,kind:'user',text,...extra})
const controlEvents=[
  event('question','用户正文引用 <command-name>/compact</command-name>。'),
  event('internal','<local-command-caveat>internal</local-command-caveat>'),
  event('model',command('model')),event('model-ok',receipt('Set model to claude-opus-4-6 (Opus 4.6)')),
  event('effort',command('effort')),event('effort-ok',receipt('Set effort level to high (this session only)')),
  event('compact',command('compact')),event('compact-ok',receipt('Compacted')),
  event('summary','Summary: earlier work',{compactSummary:true}),
  event('between','下一轮'),
  event('automatic','Summary: automatic summary',{compactSummary:true}),
  event('failed','<local-command-stderr>first line\nsecond line</local-command-stderr>'),
  {id:'reply',kind:'assistant',text:'解释 <command-name> 文本'}
]
const timeline=conversationRows(controlEvents,false,true,{})
assert.deepEqual(timeline.map(r=>r.kind),['user','command-divider','command-divider','command-divider','user','command-divider','command-divider','assistant'])
assert.equal(timeline[1].text,'模型已切换为 Opus 4.6')
assert.match(timeline[2].text,/推理强度已切换.*仅此会话/)
assert.equal(timeline[3].text,'已压缩上下文')
assert.match(timeline[3].detail,/earlier work/)
assert.equal(timeline[5].text,'已自动压缩上下文')
assert.equal(timeline[6].isError,true)
assert.match(timeline[6].detail,/second line/)
assert.ok(timeline[0].text.includes('<command-name>'))
assert.equal(conversationRows([event('alone',receipt('Fast mode ON'))],false,true,{})[0].text,'已开启快速模式')
console.log('PASS desktop command dividers, hidden caveats, grouped compact details and ordinary dialogue')

const {Remote}=await load('entry/src/main/ets/services/Remote.ets',[{name:'ssh-test-boundary',setup(b){
  b.onResolve({filter:/^(?:@kit\.|@ohos\.|libremote\.so$)/},a=>({path:a.path,namespace:'harmony'}))
  b.onLoad({filter:/.*/,namespace:'harmony'},()=>({contents:`
    export const preferences={},util={generateRandomUUID:()=>"fresh-token"},fileIo={},picker={},pasteboard={};
    export default {};
    export const request=(...args)=>globalThis.mobileInput(...args);
  `}))
}}])
const connection=Object.create(Remote.prototype)
Object.assign(connection,{owner:'mobile',token:'session',sid:'selected',identity:'current-pane',session:'tmux'})
const writes=[]
globalThis.mobileInput=(op,args)=>writes.push([op,...args])
let pending=true
const claim=async()=>{assert.ok(pending);pending=false}
const idleView={phase:'idle',nativeInput:'idle'}
for(const view of [{phase:'menu',openMenuField:'effort'},{...idleView,openMenuField:'effort'},{...idleView,pendingApprovalCount:1},{...idleView,nativeInput:'draft'}]){
  connection.control=async()=>({exclusive:true,view})
  assert.equal(await connection.send('after effort',claim),false)
  assert.equal(pending,true)
  assert.equal(writes.length,0)
}
connection.control=async()=>({exclusive:true,view:idleView})
assert.equal(await connection.send('after effort',claim),true)
assert.equal(pending,false)
assert.deepEqual(writes,[['input','mobile','session','\x1b[200~after effort\x1b[201~'],['input','mobile','session','\r']])
console.log('PASS effort menu/redraw/approval retains queued input until verified idle, then one paste and one Enter')
const deliveryText='[out/a/report.docx](out/a/report.docx) [查看报告](out/b/report.docx) `docs/notes.txt`\n\n第一份 ./out/a/guide.md 和第二份 ./out/b/guide.md\n\n```sh\ncat out/a/guide.md\n```'
const delivered=chatMarkdown(deliveryText,root,root)
assert.deepEqual(delivered.flatMap(b=>b.runs).filter(r=>r.href).map(r=>[r.text,r.href]),[
  ['report.docx','out/a/report.docx'],['查看报告','out/b/report.docx'],['notes.txt','docs/notes.txt'],
  ['guide.md','./out/a/guide.md'],['guide.md','./out/b/guide.md']])
assert.equal(delivered.at(-1).runs.map(r=>r.text).join(''),'cat out/a/guide.md')
console.log('PASS short delivery labels preserve explicit titles, code examples and distinct paths for same-name files')

const numericTable=(rule,rows)=>chatMarkdown('|项目|金额|占比|备注|\n|'+rule+'|\n'+rows.join('\n'),root,root)[0]
const values=[
  '|甲|**3.5万元**|12.5%|A12|',
  '|乙|(1,240.00)|−0.5％|待核对|',
  '|丙|—||10|'
]
assert.deepEqual(numericTable('---|---|---|---',values).align,['left','right','right','left'])
assert.deepEqual(numericTable('---|:---|:---:|---:',values).align,['left','left','center','right'])
const financial=numericTable('---|---|---|---',['|甲|`￥1,200.50`|—|0.25版本说明.md|','|乙|[3.5万元](report.md)|N/A|/|'])
assert.deepEqual(financial.align,['left','right','left','left'])
assert.equal(financial.cells[1][1][0].code,true)
assert.equal(financial.cells[2][1][0].href,'report.md')
assert.deepEqual(numericTable('---|---|---|---',values).cells[1][1],[{bold:true,code:false,text:'3.5万元'}])
console.log('PASS explicit Markdown alignment, inferred numeric columns, mixed text, missing values and numeric links')

// Drive the mobile resolver against the desktop Python helper on a temporary project tree.
const {mkdtempSync,mkdirSync,writeFileSync,rmSync}=await import('node:fs')
const {tmpdir}=await import('node:os')
const {join,resolve}=await import('node:path')
const {execFileSync}=await import('node:child_process')
const fixture=mkdtempSync(join(tmpdir(),'mobile-file-lookup-'))
const {deliveryReference,messageFileLink}=await load('entry/src/main/ets/desktop/references.js')
const helper=resolve('../resources/remote/workspace-read.py')
const inspectTree=`import sys,json,runpy,os
worker=runpy.run_path(sys.argv[1])['handle']
worker.__globals__['HOST_WORKSPACE']=os.path.realpath(sys.argv[2])
try: print(json.dumps(worker(json.loads(sys.argv[3]))))
except (OSError,ValueError) as e: print(json.dumps({'error':str(e)}))`
try {
  const session=Object.create(Remote.prototype)
  session.root='/opt/claude-code/workspace/claude/alpha/deep/session'
  const alpha='/opt/claude-code/workspace/claude/alpha',beta='/opt/claude-code/workspace/claude/乙项目'
  assert.equal(session.projectRoot,alpha)
  for(const sub of ['alpha/deep/session','alpha/other','乙项目/data','乙项目/archive','乙项目/other'])
    mkdirSync(join(fixture,'claude',sub),{recursive:true})
  const store=(p,s='data')=>writeFileSync(join(fixture,'claude',p),s)
  store('乙项目/data/入口.md');store('乙项目/archive/年度 报告.docx');store('alpha/other/current.txt')
  session.fileCall=async(op,path,offset,root)=>{
    const request={op,path,root:root.replace('/opt/claude-code/workspace','/workspace'),offset}
    const out=execFileSync('python3',['-I','-B','-c',inspectTree,helper,fixture,JSON.stringify(request)],{encoding:'utf8'})
    const data=JSON.parse(out)
    if(data.error)throw Error(data.error)
    return out
  }
  const reply='以 [说明](/workspace/claude/乙项目/data/入口.md) 为准。\n\n[交付文档](<年度 报告.docx>) 和 `current.txt`。'
  const refs=messageFiles(reply,session.root,session.projectRoot)
  const href=chatMarkdown(reply,session.root,session.projectRoot).flatMap(b=>b.runs).find(r=>r.text==='交付文档').href
  const clicked=messageFileLink(href,session.root,session.projectRoot,refs)
  assert.equal(clicked.siblingCandidates[0].root,beta)
  assert.deepEqual((await session.locate(clicked)),{root:beta,path:'archive/年度 报告.docx',info:{kind:'file',size:4}})
  const readerRef=markdownBlocks(reply,session.root,alpha).at(-1).refs[0]
  assert.deepEqual(await session.locate(readerRef,alpha),await session.locate(clicked))
  const localRef=messageFileLink('current.txt',session.root,alpha,refs)
  assert.equal((await session.locate(localRef)).path,'other/current.txt')
  store('乙项目/other/年度 报告.docx')
  const many=await session.locate(clicked)
  assert.deepEqual(many.choiceItems.map(c=>[c.root,c.path]),[[beta,'archive/年度 报告.docx'],[beta,'other/年度 报告.docx']])
  assert.equal((await session.locate(many.choiceItems[1],beta,false)).path,'other/年度 报告.docx')
  assert.equal(deliveryReference('/etc/passwd',session.root,alpha),null)
  console.log('PASS cross-project links, same-message sibling search, deep working directory, Office files and exact ambiguity choices')
} finally { rmSync(fixture,{force:true,recursive:true}) }

const steps=[{kind:'user',id:'run:0',text:'核对文件'},{kind:'assistant',id:'intro',text:'我正在核对文件。'}]
for(let i=0;i<40;i++) {
  steps.push({kind:'start',id:'call'+i,tool:'t'+i,name:'Read',text:'data/'+i},{kind:'result',id:'out'+i,tool:'t'+i,text:'long output'})
  const rows=conversationRows(steps,true,true,{})
  assert.deepEqual(rows.map(r=>r.kind),['user','live-work'])
  assert.equal(rows[1].text,'我正在核对文件。')
  assert.equal(rows[1].detail,'已完成 · Read · data/'+i)
}
steps.push({kind:'assistant',id:'final',text:'总计 40 个文件。'},{kind:'end',id:'done',text:''})
assert.deepEqual(conversationRows(steps,true,true,{}).map(r=>r.kind),['user','process','assistant'])
assert.equal(conversationRows(steps,false,true,{})[2].text,'总计 40 个文件。')
assert.equal(conversationRows(steps,false,true,{'run:0':true}).filter(r=>r.kind==='result').length,40)
const failedNoFinal=[{kind:'user',id:'f1:0',text:'运行脚本'},{kind:'thinking',id:'f1:1',text:'检查'},
  {kind:'start',id:'f1:2',tool:'t-fail',name:'Bash',text:'false'},{kind:'result',id:'f1:3',tool:'t-fail',failed:true,text:'exit 1'}]
assert.deepEqual(conversationRows(failedNoFinal,false,true,{}).map(r=>r.kind),['user','process'])
assert.equal(conversationRows(failedNoFinal,false,true,{})[1].expanded,false)
assert.match(conversationRows(failedNoFinal,false,true,{})[1].text,/1 项失败/)
assert.ok(conversationRows(failedNoFinal,false,true,{'f1:0':true}).some(r=>r.kind==='result'))
const singleHistoryWork=[{kind:'start',id:'h1:0',tool:'t-h1',name:'Read',text:'a.ts'},{kind:'result',id:'h1:1',tool:'t-h1',text:'ok'}]
assert.deepEqual(conversationRows(singleHistoryWork,false,true,{}).map(r=>r.kind),['process'])
assert.equal(conversationRows(singleHistoryWork,false,true,{})[0].expanded,false)
const unendedIdle=[{kind:'user',id:'u2:0',text:'分析'},{kind:'thinking',id:'u2:1',text:'思考中'},
  {kind:'start',id:'u2:2',tool:'t2',name:'Read',text:'b.ts'},{kind:'result',id:'u2:3',tool:'t2',text:'content'},
  {kind:'assistant',id:'u2:4',text:'正式回答'}]
assert.deepEqual(conversationRows(unendedIdle,false,true,{}).map(r=>r.kind),['user','process','assistant'])
assert.equal(conversationRows(unendedIdle,false,true,{})[1].expanded,false)
console.log('PASS fixed-size live work row, final answer and full expandable tool history')

const {readFileSync,appendFileSync,unlinkSync}=await import('node:fs')
const catalog=Object.create(Remote.prototype)
const config=mkdtempSync(join(tmpdir(),'mobile-catalog-'))
const catalogProgram=readFileSync('entry/src/main/resources/rawfile/catalog.txt','utf8')
const probe='import sys,base64,zlib;exec(zlib.decompress(base64.b64decode(sys.stdin.buffer.readline())))'
try {
  const project=join(config,'projects','mobile')
  mkdirSync(project,{recursive:true})
  const ids=['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222']
  const line=(id,text)=>JSON.stringify({sessionId:id,type:'user',message:{content:text}})+'\n'
  for (const id of ids) writeFileSync(join(project,id+'.jsonl'),line(id,'第一条消息'))
  Object.assign(catalog,{owner:'fixture',catalogRows:new Map(),catalogProgram})
  let delta=[]
  catalog.exec=async(cmd,input)=>{
    const out=execFileSync('python3',['-I','-B','-c',probe,'--known-revisions'],{
      env:{...process.env,CLAUDE_CONFIG_DIR:config},input,encoding:'utf8'})
    delta=out.trim().split('\n').map(JSON.parse)
    return out
  }
  const cold=await catalog.list()
  assert.equal(cold.length,2)
  assert.deepEqual(await catalog.list(),cold)
  assert.ok(delta.every(r=>r.unchanged))
  appendFileSync(join(project,ids[0]+'.jsonl'),line(ids[0],'需要更新的第二条会话摘要'))
  await catalog.list()
  assert.equal(delta.filter(r=>r.unchanged).length,1)
  writeFileSync(join(project,'sessions-index.json'),JSON.stringify({entries:[{sessionId:ids[0],customTitle:'新标题'}]}))
  assert.equal((await catalog.list()).find(r=>r.id===ids[0]).summary,'新标题')
  unlinkSync(join(project,ids[1]+'.jsonl'))
  assert.deepEqual((await catalog.list()).map(r=>r.id),[ids[0]])
  console.log('PASS catalog warm refresh, changed transcript, metadata rename and deleted sessions')
} finally { rmSync(config,{force:true,recursive:true}) }

writes.length=0
Object.assign(connection,{sid:'active',identity:'remote-pane',session:'managed-session'})
await connection.detach()
assert.deepEqual(writes,[['detach','mobile','session']])
assert.equal(connection.owner,'mobile')
assert.equal(connection.token,'')
console.log('PASS closing the active attachment releases only its channel and keeps the host connection')

const prompt = {kind:'user',id:'pulse-prompt',text:'检查文件'}
const agent = (id,key,phase,extra={}) => ({kind:'agent',id,text:'',agent:{key,phase,record:'update',...extra}})
const childEvents = [
  agent('a1','a','queued',{record:'spawn',name:'检查目录'}),
  agent('a2','a','running',{childId:'child-a'}),
  agent('b1','b','queued',{record:'spawn',name:'检查文件'}),
  agent('b2','b','running',{childId:'child-b'})
]
const workRows = conversationRows([prompt,...childEvents],true,true,{})
assert.deepEqual(workRows.map(r=>r.kind), ['user','live-work'])
assert.match(workRows[1].agentLabel,/2 个子 Agent 工作中/)
const mainFinished = [prompt,...childEvents,{kind:'assistant',id:'out',text:'结果已就绪'},{kind:'end',id:'end',text:''}]
const firstDone = agent('notice-a','','completed',{record:'notice',taskId:'child-a'})
const background = conversationRows([...mainFinished,firstDone],false,true,{})
assert.equal(background.at(-1).text,'子 Agent 工作中 · 检查文件')
assert.equal(background.at(-2).text,'结果已就绪')
const bgShell = conversationRows(mainFinished,false,true,{},'1 个后台命令运行中')
assert.equal(bgShell.at(-1).kind,'live-agents')
assert.match(bgShell.at(-1).text,/后台命令运行中/)
const pendingToolRows = conversationRows([prompt,{kind:'start',id:'sh1',tool:'sh1',name:'Bash',text:'npm run build'}],false,true,{})
assert.equal(pendingToolRows.at(-1).kind,'live-work')
assert.match(pendingToolRows.at(-1).detail,/Bash/)
for (const ending of [
  agent('notice-b','','completed',{record:'notice',taskId:'child-b'}),
  {kind:'result',id:'failed',tool:'b',failed:true,text:''},
  {kind:'result',id:'stopped',tool:'stop',stoppedAgentTask:'child-b',text:''}
]) {
  const terminalRows=conversationRows([...mainFinished,firstDone,{kind:'start',tool:'stop',name:'TaskStop',id:'stop',text:''},
    ending,agent('replayed-b','b','queued',{record:'spawn'}),agent('link','b','unknown',{record:'link',childId:'child-b'})],false,true,{})
  assert.ok(!terminalRows.some(r=>r.kind==='live-agents' || r.agentLabel))
}
console.log('PASS parallel child activity, independent parent completion, terminal receipts, TaskStop and late replay')

const sharedReady={exclusive:false,peerRevision:'peer-state',view:{...idleView,canControl:true,generation:'10:23'}}
const pasted={...sharedReady,draftMatches:true,view:{...sharedReady.view,phase:'unknown'}}
Object.assign(connection,{owner:'mobile',token:'attached',identity:'pane',session:'tmux',sid:'sid'})
const textToSend='第一行\n第二行'
function sharedReads(after) {
  connection.control=async (op,fields)=>{
    assert.equal(op,'read')
    if (!fields) return sharedReady
    assert.equal(fields.expectedDraft,textToSend)
    return after
  }
  writes.length=0
}
sharedReads(pasted)
assert.equal(await connection.send(textToSend),true)
assert.deepEqual(writes.map(w=>w.at(-1)),['\x1b[200~第一行\r第二行\x1b[201~','\r'])
for(const after of [{...pasted,draftMatches:false},{...pasted,peerRevision:'changed'},
  {...pasted,view:{...pasted.view,generation:'replaced'}},{...pasted,view:{...pasted.view,pendingApprovalCount:1}}]) {
  sharedReads(after)
  await assert.rejects(()=>connection.send(textToSend),/提交回执未确认/)
  assert.equal(writes.length,1)
}
writes.length=0
connection.control=async()=>({...sharedReady,view:{...sharedReady.view,canControl:false}})
await assert.rejects(()=>connection.send('正文'),/其他客户端正在操作/)
assert.equal(await connection.send('排队',()=>assert.fail('claimed')),false)
assert.equal(writes.length,0)
console.log('PASS quiet shared session sends once, active peers preserve input, changed draft/peer/process/approval prevent Enter')

const candidate={id:'11111111-1111-4111-8111-111111111111',cwd:'/workspace',summary:'test'}
const multiple={state:'conflict',instances:[{pid:101},{pid:202}],unidentified:[]}
const active={state:'active',instances:[{pid:101}],unidentified:[]}
for (const failure of [multiple, Error('ServerSync: Session conflict; PIDs [101, 202].')]) {
  connection.exec=async cmd=>{
    if(cmd.endsWith('version'))return '1'
    assert.ok(cmd.includes(' ensure managed '))
    if(failure instanceof Error)throw failure
    return JSON.stringify(failure)
  }
  await assert.rejects(()=>connection.open(candidate,false), /冲突.*101.*202/)
  assert.equal(connection.boundTo('sid'),true)
  assert.equal(writes.length,0)
}
connection.exec=async cmd=>cmd.endsWith('version')?'1':JSON.stringify(cmd.includes(' inspect ')?multiple:active)
connection.control=async()=>({confirmed:false})
await assert.rejects(()=>connection.open(candidate,false), /冲突.*101.*202/)
assert.deepEqual(writes.map(w=>w[0]),['attach','detach'])
assert.equal(connection.boundTo(candidate.id),false)
connection.control=async()=>({confirmed:true,session:'tmux',identity:'pane'})
await connection.open(candidate,false)
assert.equal(connection.boundTo(candidate.id),true)
console.log('PASS conflict in report/stderr preserves previous attachment, late conflict releases only new channel, unique session recovers')

const sharedWorkerTest=`
from unittest.mock import patch
worker = Control.__new__(Control)
worker.clients = 2
worker.peers_quiet = True
worker.peers = [{"pid":"17","activity":100}]
worker.foreground_input = True
worker.session_name = None
worker.req = {"expectedDraft":"第一行\\n第二行"}
worker.cursor = (8, 2)
lines = ["────────", "❯ 第一行", "  第二行", "────────", "? for shortcuts"]
def read(phase):
    with patch.object(Control.__bases__[0], "build_read_payload", return_value={"view":{"phase":phase}}):
        return worker.build_read_payload(lines, {}, {}, {}, 0)
first = read("unknown")
assert first["draftMatches"]
worker.peers[0]["activity"] += 1
assert read("unknown")["peerRevision"] != first["peerRevision"]
lines[2] = "  已改变"
assert not read("unknown")["draftMatches"]
worker.peers_quiet = False
assert "peerRevision" not in read("draft")
assert "draftMatches" not in read("approval")
`
execFileSync('python3',['-I','-B','-c',
  "import sys,base64,zlib; n={'__name__':'mobile'}; exec(zlib.decompress(base64.b64decode(sys.stdin.buffer.readline())),n); exec(sys.stdin.buffer.read(),n)"],
  {input:readFileSync('entry/src/main/resources/rawfile/controls.txt','utf8')+'\n'+sharedWorkerTest})
console.log('PASS packaged worker verifies wrapped Chinese draft and changing peer activity')
