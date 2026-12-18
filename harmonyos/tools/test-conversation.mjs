// Run from harmonyos after building the desktop adapters.
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {readFileSync as readAsset} from 'node:fs'
import {build} from 'esbuild'
async function load(file,plugins=[]) {
  const out=await build({entryPoints:[file],bundle:true,format:'esm',write:false,platform:'node',plugins,resolveExtensions:['.ets','.ts','.js'],loader:{'.ets':'ts'}})
  return import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].contents).toString('base64'))
}
const {reconcileGuides,needsTranscriptRefresh,matchesReceipt}=await load('entry/src/main/ets/services/Outbox.ets',[{name:'native-test-imports',setup(b){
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
assert.equal(matchesReceipt({historyDigest:'new',text:'same'},'same','old'),false)
assert.equal(matchesReceipt({historyDigest:'new',text:'short'},'full','new'),true)
assert.equal(matchesReceipt({historyText:'a\r\nb'},'a\nb'),true)
const firstGuide={...waiting,log:'absent:first',guide:'uncertain',uncertain:true}
assert.deepEqual(reconcileGuides([firstGuide],[consumed],'real','pane','first'),[])
assert.deepEqual(reconcileGuides([firstGuide],[consumed],'real','pane','other'),[firstGuide])
const oldEvent={kind:'user',text:'<task-notification><event>work</event></task-notification>'}
assert.equal(needsTranscriptRefresh([oldEvent]),true)
assert.equal(needsTranscriptRefresh([{...oldEvent,history:'user_message'}]),false)
assert.equal(needsTranscriptRefresh([{kind:'user',text:'\n\n<pasted_content id="abcd">\n正文\n</pasted_content id="abcd">\n'}]),true)
const {messageFiles,attachmentFiles,markdownBlocks}=await load('entry/src/main/ets/desktop/references.js')
const root='/opt/claude-code/workspace/mobile-test'
const refs=messageFiles('[打开](docs/guide.md#L42)\n\n```\nsecret.txt\n```',root,root)
assert.deepEqual(refs.map(({path,line})=>[path,line]),[['docs/guide.md',42]])
assert.deepEqual(markdownBlocks('[代码](details.ts#L2)',root+'/docs',root)[0].refs.map(({path,line})=>[path,line]),[['docs/details.ts',2]])
const mixedReply='产物：out/report_v1.pptx、out/report_v1.pdf，工程在 `project/pages/` 与 `src/`，运行 `./build.sh v2` 或 `./editor`，临界线 Re(s)=1/2 与 1/pˢ。'
const mixedRefs=messageFiles(mixedReply,root,root)
assert.deepEqual(attachmentFiles(mixedRefs).map(r=>r.path),['out/report_v1.pptx','out/report_v1.pdf'])
assert.ok(!mixedRefs.some(r=>r.path.includes('pˢ') || r.path.endsWith('/2') || r.path.includes('build.sh v2')))
const {conversationRows: harmonyRows,initialTurnIndex}=await load('entry/src/main/ets/desktop/interactions.js')
const ios = process.argv.includes('--ios')
  ? runInNewContext(readAsset(new URL('../../ios/App/ConversationEngine.txt',import.meta.url),'utf8')+';Harmony')
  : undefined
const repeated = Array.from({length:8}, (_,i)=>[
  {kind:'user',id:'u'+i,text:'继续',logOffset:i},
  {kind:'assistant',id:'a'+i,text:'收到'},
  {kind:'end',id:'e'+i,text:''}
]).flat()
repeated.push({kind:'assistant',id:'continuation',text:'核对完成'},{kind:'end',id:'end',text:''})
assert.equal(initialTurnIndex(repeated),2)
const userIds = rows => rows.filter(r=>r.kind==='user').map(r=>r.id)
for (const start of [2,0]) {
  const expected = Array.from({length:8-start},(_,i)=>'u'+(i+start))
  assert.deepEqual(userIds(harmonyRows(repeated,false,true,{},'',false,false,false,start)),expected)
  if (ios) {
    assert.equal(ios.initialTurnIndex(repeated),2)
    assert.deepEqual(userIds(JSON.parse(ios.project(repeated,false,true,{},'',false,'/workspace/claude',false,false,start))),expected)
  }
}
let comparisons = 0
function conversationRows(records,active,fold,overrides,background='',busy=false,idle=false,pendingNew=false) {
  const rows = harmonyRows(records,active,fold,overrides,background,busy,idle,pendingNew)
  if (ios) {
    const cwd = '/workspace/claude'
    const rendered = JSON.parse(ios.project(records,active,fold,overrides,background,busy,cwd,idle,pendingNew))
    const visible = rows.filter(row => !row.pairedWithStart)
    assert.equal(rendered.length,visible.length)
    visible.forEach((row,index) => {
      for (const [key,value] of Object.entries(JSON.parse(JSON.stringify(row)))) {
        const expected = key === 'text' && row.kind === 'user' ? ios.attachmentMessage(value,cwd,[]).body : value
        assert.deepEqual(rendered[index][key],expected,'iOS/Harmony '+row.kind+' '+key)
      }
    })
    comparisons++
  }
  return rows
}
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
const diagram='┌─────┐\n│ 说明 │\n├──┬──┤\n│甲│乙│\n├──┴──┤\n│项目 | 数量│\n│合计 | 2│\n└─────┘'
for (const source of [diagram,'~~~text\n'+diagram+'\n~~~']) {
  const bands=chatMarkdown(source)
  assert.deepEqual(bands.map(b=>b.kind),['table','table','table'])
  assert.equal(bands[1].cells[0][1][0].text,'乙')
  assert.equal(bands[2].cells[1][1][0].text,'2')
}
assert.equal(chatMarkdown('~~~\n┌─────┐\n│片段│\n~~~')[0].kind,'code')
const activity={kind:'monitor',id:'monitor:0',description:'后台监控',text:'构建完成'}
const finalAnswer={kind:'assistant',id:'reply:0',text:'Decompose monthly unit totals'}
const thread=[records[0],finalAnswer,activity]
const running=harmonyRows(thread,true,true,{})
assert.equal(running[1].text,finalAnswer.text)
assert.equal(running.at(-1).liveSteps.at(-1).text,activity.text)
assert.match(running.at(-1).summaryHeadline,/监控 1 条/)
const finished=harmonyRows([...thread,records[3]],false,true,{})
assert.deepEqual(finished.map(r=>r.kind),['user','process','assistant'])
assert.equal(finished.at(-1).text,finalAnswer.text)
assert.equal(harmonyRows([...thread,records[3]],false,false,{}).filter(r=>r.kind==='monitor').length,1)
const job={kind:'start',id:'job',tool:'cmd',name:'Bash',description:'核对报告',text:'do-work'}
assert.equal(harmonyRows([records[0],job],true,true,{}).at(-1).liveSteps[0].command,'Bash · 核对报告')
const {parseTerminalPromptLines:reviewPage,buildPromptKeystrokes:reviewKeys}=await load('entry/src/main/ets/desktop/terminalPrompt.js')
for(const actions of [['❯ 1. Submit answers','  2. Cancel'],['❯ Submit answers'],[]]){
  const q=reviewPage(['Review your answers','  • 格式 → PDF','',...actions,'Enter to submit · Esc to cancel'])
  assert.ok(q?.isSubmitTab && q.options[0].isSubmit)
  assert.deepEqual(reviewKeys(q,{type:'submit'}).map(k=>k.data),['\r'])
}
console.log('PASS Mac baseline: receipts, legacy cache refresh, diagrams, structured tool status, monitor folding and submit')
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
// Cancelled / unchanged / inspect-only /effort & /model must be hidden without masking prior turnStats
const noopControlTimeline=conversationRows([
  {id:'u-real',kind:'user',text:'检查状态',time:'2026-12-05T10:00:00.000Z'},
  {id:'a-real',kind:'assistant',text:'一切正常。',time:'2026-12-05T10:00:06.000Z'},
  {id:'e-real',kind:'end',text:'',time:'2026-12-05T10:00:07.000Z',durationMs:7000},
  event('ef-cancel',command('effort')),event('ef-cancel-out',receipt('Cancelled')),
  event('md-cancel',command('model')),event('md-cancel-out',receipt('Cancelled')),
  event('ef-kept',command('effort')),event('ef-kept-out',receipt('Kept effort level as high')),
  event('md-kept',command('model')),event('md-kept-out',receipt('Kept model as claude-opus-4-6')),
  event('ef-bare',command('effort')),
],false,true,{})
assert.deepEqual(noopControlTimeline.map(r=>r.kind),['user','assistant'])
assert.equal(noopControlTimeline[1].turnStats?.durationMs,7000)
const backtickModel=conversationRows([
  event('md-bt',command('model')),
  event('md-bt-out',receipt('Set model to `Opus 5.5 (default)` and saved as your default for new sessions')),
],false,true,{})
assert.deepEqual(backtickModel.map(r=>r.text),['模型已切换为 Opus 5.5'])
console.log('PASS desktop command dividers, hidden caveats, suppressed no-op effort/model, grouped compact details and ordinary dialogue')

const {Remote}=await load('entry/src/main/ets/services/Remote.ets',[{name:'ssh-test-boundary',setup(b){
  b.onResolve({filter:/^(?:@kit\.|@ohos\.|libremote\.so$)/},a=>({path:a.path,namespace:'harmony'}))
  b.onLoad({filter:/.*/,namespace:'harmony'},()=>({contents:`
    export const preferences={},hilog={info:()=>{},warn:()=>{},error:()=>{}},fileIo={},picker={},pasteboard={};
    export const util={generateRandomUUID:()=>"fresh-token",TextEncoder:class{encodeInto(s){return new TextEncoder().encode(s)}},TextDecoder:{create:()=>({decodeToString:(u)=>new TextDecoder().decode(u)})}};
    export default {};
    export const request=(...args)=>globalThis.mobileInput(...args);
  `}))
}}])
const connection=Object.create(Remote.prototype)
{
  const client=Object.create(Remote.prototype)
  const confirmation={model:'Sonnet',generation:'1',at:20,effort:'high',effortAt:20000}
  Object.assign(client,{token:'A',settings:new Map()})
  client.rpc=async(op,fields)=>{
    if(op==='select')return {ok:true,data:{receipt:'Sonnet',snapshot:{confirmation,view:{generation:'1',model:'Sonnet',effort:'high'}}}}
    assert.equal(fields.confirmation,client.token==='A'?confirmation:undefined)
    return {ok:true,data:{view:{generation:'2',model:'Sonnet'}}}
  }
  await client.control('select',{field:'model'})
  client.token='B'
  await client.control('read')
  client.token='A'
  await client.control('read')
  assert.equal(client.settings.size,0)
}
Object.assign(connection,{settings:new Map(),owner:'mobile',token:'session',sid:'selected',identity:'current-pane',session:'tmux'})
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
  assert.deepEqual(rows.map(r=>r.kind),['user','assistant','live-work'])
  assert.equal(rows[1].text,'我正在核对文件。')
  assert.equal(rows[1].liveProse,true)
  assert.equal(rows[1].suppressAuthor,undefined)
  assert.equal(rows[2].text,'我正在核对文件。')
  assert.equal(rows[2].detail,'已完成 · Read · data/'+i)
  assert.match(rows[2].summaryHeadline,/读取/)
}
steps.push({kind:'assistant',id:'mid2',text:'已核对完 40 个文件，准备汇总。'})
const twoProseLive=conversationRows(steps,true,true,{})
assert.deepEqual(twoProseLive.map(r=>r.kind),['user','assistant','assistant','live-work'])
assert.equal(twoProseLive[1].suppressAuthor,undefined)
assert.equal(twoProseLive[2].suppressAuthor,true)
assert.equal(twoProseLive[2].liveProse,true)
steps.push({kind:'start',id:'call-summary',tool:'t-sum',name:'Bash',text:'wc -l'},{kind:'result',id:'out-summary',tool:'t-sum',text:'40'})
steps.push({kind:'assistant',id:'final',text:'总计 40 个文件。'},{kind:'end',id:'done',text:''})
assert.deepEqual(conversationRows(steps,true,true,{}).map(r=>r.kind),['user','process','assistant'])
assert.equal(conversationRows(steps,false,true,{})[2].text,'总计 40 个文件。')
assert.equal(conversationRows(steps,false,true,{'run:0':true}).filter(r=>r.kind==='result').length,41)
assert.ok(conversationRows(steps,false,true,{'run:0':true}).some(r=>r.kind==='assistant'&&r.inProcess&&r.text==='我正在核对文件。'))
assert.ok(conversationRows(steps,false,true,{'run:0':true}).some(r=>r.kind==='assistant'&&r.inProcess&&r.text==='已核对完 40 个文件，准备汇总。'))
// 终端权威空闲时，不因遗留未配对工具永远卡在 live-work
const stalePending=[{kind:'user',id:'sp:0',text:'测试'},{kind:'start',id:'sp:1',tool:'sp-t1',name:'Bash',text:'sleep 1'}]
assert.equal(conversationRows(stalePending,false,true,{},'',false,false).at(-1).kind,'live-work')
assert.equal(conversationRows(stalePending,false,true,{},'',false,true).at(-1).kind,'process')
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
const resumed = [
  prompt,
  {...agent('old','prev','completed',{record:'notice',taskId:'child-a'}),time:'2026-12-11T14:05:47Z'},
  {...agent('new','next','running',{record:'spawn',childId:'child-a'}),time:'2026-12-11T14:53:41Z'}
]
assert.equal(conversationRows(resumed,false,true,{},'',false,true).at(-1).agentCount,1)
const workRows = conversationRows([prompt,...childEvents],true,true,{})
assert.deepEqual(workRows.map(r=>r.kind), ['user','live-work'])
assert.match(workRows[1].agentLabel,/2 个子 Agent 工作中/)
const mainFinished = [prompt,...childEvents,{kind:'assistant',id:'out',text:'结果已就绪'},{kind:'end',id:'end',text:''}]
const firstDone = agent('notice-a','','completed',{record:'notice',taskId:'child-a'})
const background = conversationRows([...mainFinished,firstDone],false,true,{})
assert.equal(background.at(-1).text,'子 Agent 工作中 · 检查文件')
assert.equal(background.at(-2).text,'结果已就绪')
const idleAgent = conversationRows([...mainFinished, firstDone], false, true, {}, '', false, true)
assert.equal(idleAgent.at(-1).agentCount, 1)
assert.equal(idleAgent.at(-1).kind, 'live-agents')
assert.equal(conversationRows([...mainFinished,firstDone,agent('done-b','','completed',{record:'notice',taskId:'child-b'})],false,true,{},'',false,true).at(-1).id,'out')
assert.ok(!conversationRows([prompt, childEvents[0]],false,true,{},'',false,true).some(r => r.agentCount))
assert.equal(conversationRows([prompt],true,true,{},'3 个后台子 Agent 运行中',true).at(-1).agentCount,3)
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

const timedTurn = [
  {kind:'user',id:'tm:u',text:'检查并汇总',time:'2026-12-05T09:00:00.000Z'},
  {kind:'assistant',id:'tm:a1',text:'先执行检查脚本。',time:'2026-12-05T09:00:03.000Z',usage:{input:100,output:40,cacheRead:1000,cacheCreate:200,messageId:'msg-1'}},
  {kind:'start',id:'tm:s1',tool:'t1',name:'Bash',text:'npm test',time:'2026-12-05T09:00:04.000Z',usage:{input:100,output:40,cacheRead:1000,cacheCreate:200,messageId:'msg-1'}},
  {kind:'agent',id:'tm:ag1',text:'',time:'2026-12-05T09:00:05.000Z',agent:{key:'ag1',phase:'queued',record:'spawn',name:'分析子任务'}},
  {kind:'agent',id:'tm:ag2',text:'',time:'2026-12-05T09:00:06.000Z',agent:{key:'ag1',phase:'running',childId:'c1'}}
]
const liveTimed = conversationRows(timedTurn,true,true,{})
assert.equal(liveTimed.at(-1).kind,'live-work')
assert.equal(liveTimed.at(-1).liveSteps.length,1)
assert.equal(liveTimed.at(-1).liveSteps[0].text,'先执行检查脚本。')
assert.equal(liveTimed.at(-1).liveSteps[0].command,'Bash · npm test')
assert.equal(liveTimed.at(-1).liveSteps[0].running,true)
assert.equal(liveTimed.at(-1).cmdStartedAt,Date.parse('2026-12-05T09:00:04.000Z'))
assert.equal(liveTimed.at(-1).agentCount,1)
assert.equal(liveTimed.at(-1).agentName,'分析子任务')
assert.equal(liveTimed.at(-1).agentStartedAt,Date.parse('2026-12-05T09:00:05.000Z'))

const doneTurn = [
  ...timedTurn,
  {kind:'result',id:'tm:r1',tool:'t1',text:'ok',time:'2026-12-05T09:00:15.000Z'},
  {kind:'agent',id:'tm:ag3',text:'',time:'2026-12-05T09:00:18.000Z',agent:{key:'ag1',phase:'completed',record:'notice',taskId:'c1'}},
  {kind:'assistant',id:'tm:final',text:'全部通过，结论如下。',time:'2026-12-05T09:00:22.000Z',usage:{input:200,output:80,cacheRead:2000,cacheCreate:0,messageId:'msg-2'}},
  {kind:'end',id:'tm:end',text:'',time:'2026-12-05T09:00:22.500Z',durationMs:22500}
]
const doneRows = conversationRows(doneTurn,false,true,{})
assert.deepEqual(doneRows.map(r=>r.kind),['user','process','assistant'])
assert.equal(doneRows[1].expanded,false)
assert.equal(doneRows[2].text,'全部通过，结论如下。')
assert.equal(doneRows[2].turnStats.durationMs,22500)
assert.equal(doneRows[2].turnStats.finishedAt,Date.parse('2026-12-05T09:00:22.500Z'))
// msg-1 deduplicated (1340) + msg-2 (2280) = 3620
assert.equal(doneRows[2].turnStats.totalTokens,3620)
console.log('PASS liveSteps pairing, ticking timestamps, subagent metadata and deduplicated turnStats')

// Regression: post-compact active work, post-end_turn subagent continuation, terminalBusy persistence, per-command reset & fallback diff patch
const continuationRecords = [
  {kind:'user',id:'ct:u',text:'开始重构',time:'2026-12-05T15:50:00.000Z'},
  {kind:'user',id:'ct:cmp',text:'Summary: compacted',compactSummary:true,time:'2026-12-05T15:52:00.000Z'},
  {kind:'start',id:'ct:e1',tool:'ed1',name:'Edit',path:'/workspace/a.js',before:'const a = 1',after:'const a = 2',time:'2026-12-05T15:54:00.000Z'},
  {kind:'result',id:'ct:er1',tool:'ed1',text:'ok',time:'2026-12-05T15:54:01.000Z'},
  {kind:'assistant',id:'ct:wait',text:'等待子智能体交回。',time:'2026-12-05T15:59:46.000Z'},
  {kind:'end',id:'ct:end1',text:'',time:'2026-12-05T15:59:47.000Z'},
  {kind:'thinking',id:'ct:th2',text:'继续构建',time:'2026-12-05T16:03:06.000Z'},
  {kind:'start',id:'ct:b1',tool:'bash1',name:'Bash',text:'npm run build',time:'2026-12-05T16:03:11.000Z'}
]
const contRows = conversationRows(continuationRecords, true, true, {'ct:e1': true}, '', true)
assert.equal(contRows.at(-1).kind, 'live-work')
assert.equal(contRows.at(-1).activeToolId, 'bash1')
assert.equal(contRows.at(-1).activeToolName, 'Bash')
assert.equal(contRows.at(-1).cmdStartedAt, Date.parse('2026-12-05T16:03:11.000Z'))
assert.ok(contRows.some(r => r.kind === 'command-divider'))
assert.ok(contRows.some(r => r.kind === 'assistant' && r.text === '等待子智能体交回。'))
assert.ok(!contRows.some(r => r.turnStats))
// Once the merged continuation turn completes, intermediate progress prose folds into process,
// full merged duration spans from first work step to final end, and expanded view exposes Edit fallback diff patch.
const contFinished = [
  ...continuationRecords,
  {kind:'result',id:'ct:br1',tool:'bash1',text:'built',time:'2026-12-05T16:03:20.000Z'},
  {kind:'assistant',id:'ct:final',text:'全部重构并构建完成。',time:'2026-12-05T16:03:25.000Z',usage:{input:300,output:120,messageId:'ct-msg-final'}},
  {kind:'end',id:'ct:end2',text:'',time:'2026-12-05T16:03:26.000Z',durationMs:15000}
]
const contDoneCollapsed = conversationRows(contFinished, false, true, {})
const contProc = contDoneCollapsed.find(r => r.kind === 'process')
assert.ok(contProc && /9 分 26 秒/.test(contProc.text), 'expected merged duration in collapsed process: ' + contProc?.text)
assert.ok(!contDoneCollapsed.some(r => r.kind === 'assistant' && r.text === '等待子智能体交回。'))
assert.equal(contDoneCollapsed.at(-1).text, '全部重构并构建完成。')
assert.ok(contDoneCollapsed.at(-1).turnStats && contDoneCollapsed.at(-1).turnStats.totalTokens === 420)
const contDoneExpanded = conversationRows(contFinished, false, true, {'ct:e1': true})
const editRow = contDoneExpanded.find(r => r.id === 'ct:e1')
assert.ok(editRow && editRow.patch && editRow.patch.includes('-const a = 1') && editRow.patch.includes('+const a = 2'))

// Even if latest turn is ended, terminalBusy=true keeps a live-work indicator visible across restarts
const busyRestartRows = conversationRows(doneTurn, true, true, {}, '', true)
assert.equal(busyRestartRows.at(-1).kind, 'live-work')
assert.ok(!busyRestartRows.some(r => r.turnStats))
console.log('PASS post-compact & continuation active turns, terminalBusy persistence, per-command timer and fallback diff patch')

// LaTeX math parsing & pure SVG 1.1 compilation + attachment display naming & .tmp safe deletion
const mathBlocks = chatMarkdown('取的是 \\(x=10^{8.6}\\) 与 $10^9$，风险因子从 $0.27$ 到 $0.45$，费用 $100 到 $200（区间 $100-$200）：\n\n\\[\\zeta(s)=\\sum_{n=1}^{\\infty}\\frac{1}{n^s}\\]\n\n`$not_math$`', root, root)
assert.ok(mathBlocks[0].runs.some(r => r.math && r.text === 'x=10^{8.6}'))
assert.ok(mathBlocks[0].runs.some(r => r.math && r.text === '10^9'))
assert.ok(mathBlocks[0].runs.some(r => r.math && r.text === '0.27'))
assert.ok(mathBlocks[0].runs.some(r => r.math && r.text === '0.45'))
assert.ok(!mathBlocks[0].runs.some(r => r.math && r.text.includes('100')))
assert.equal(mathBlocks[1].kind, 'math')
assert.match(mathBlocks[1].runs[0].text, /\\zeta\(s\)/)
assert.ok(mathBlocks[2].runs.some(r => r.code && r.text === '$not_math$'))
const {renderLatexToSvg} = await load('entry/src/main/ets/desktop/mathRenderer.js')
const numSvg = renderLatexToSvg('0.27', false, '#1F2328')
assert.ok(numSvg.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"') && numSvg.widthEm > 1)
const svgRes = renderLatexToSvg('\\xi(s)=\\frac{1}{2}s(s-1)\\pi^{-s/2}\\Gamma(s/2)\\zeta(s)', true, '#F0F0F0')
assert.ok(svgRes.svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'))
assert.ok(!svgRes.svg.includes('<use') && !svgRes.svg.includes('currentColor') && !svgRes.svg.includes('ex"'))
assert.ok(svgRes.svg.includes('fill="#F0F0F0"'))
assert.ok(svgRes.widthEm > 5 && svgRes.heightEm > 1)
const {attachmentDisplayName} = await import('data:text/javascript;base64,'+Buffer.from(attachmentSource.outputFiles[0].contents).toString('base64'))
const mixedAtts = [
  {path:'/workspace/a/.tmp/IMG_1.jpg',name:'IMG_1.jpg',photo:true},
  {path:'/workspace/a/.tmp/设计方案.pdf',name:'设计方案.pdf',photo:false},
  {path:'/workspace/a/.tmp/IMG_2.png',name:'IMG_2.png',photo:true}
]
assert.deepEqual(mixedAtts.map((_,i)=>attachmentDisplayName(mixedAtts,i)), ['图片1','设计方案.pdf','图片2'])
const {realpathSync} = await import('node:fs')
const tmpFixture = realpathSync(mkdtempSync(join(tmpdir(), 'mobile-upload-del-')))
try {
  mkdirSync(join(tmpFixture, '.tmp'), {recursive: true})
  writeFileSync(join(tmpFixture, '.tmp', 'shot.png'), 'png')
  const delSpec = Buffer.from(JSON.stringify({op:'delete',root:tmpFixture,name:'shot.png'})).toString('base64')
  const delOut = JSON.parse(execFileSync('python3', ['-I','-B',resolve('../resources/remote/workspace-upload.py'), delSpec], {encoding:'utf8'}))
  assert.equal(delOut.deleted, true)
  const delAgain = JSON.parse(execFileSync('python3', ['-I','-B',resolve('../resources/remote/workspace-upload.py'), delSpec], {encoding:'utf8'}))
  assert.equal(delAgain.deleted, false)
} finally { rmSync(tmpFixture, {force:true, recursive:true}) }
console.log('PASS HarmonyOS LaTeX SVG 1.1 compilation, currency safety, image numbering and remote .tmp deletion')

// SSH foreground keepalive, silent network monitor & auto-reconnect contract checks (no intrusive DATA_TRANSFER banner)
const moduleJson = JSON.parse(readFileSync(resolve('entry/src/main/module.json5'), 'utf8'))
const permNames = (moduleJson.module.requestPermissions || []).map(p => p.name)
assert.ok(permNames.includes('ohos.permission.GET_NETWORK_INFO'))
assert.ok(!permNames.includes('ohos.permission.KEEP_BACKGROUND_RUNNING'))
assert.ok(!(moduleJson.module.abilities?.[0]?.backgroundModes || []).includes('dataTransfer'))
const remoteCpp = readFileSync(resolve('entry/src/main/cpp/remote.cpp'), 'utf8')
assert.ok(remoteCpp.includes('TCP_USER_TIMEOUT') && remoteCpp.includes('ssh_channel_open_session'))
assert.ok(remoteCpp.includes('op=="abort"') && remoteCpp.includes('abortActiveSocket'))
const remoteEts = readFileSync(resolve('entry/src/main/ets/services/Remote.ets'), 'utf8')
assert.ok(remoteEts.includes('DEVICE_FIRST_UNLOCKED') && remoteEts.includes('keySecretCache'))
assert.ok(remoteEts.includes('export function isSshTransportError') && remoteEts.includes('export function isPreSendDropError'))
const bgEts = readFileSync(resolve('entry/src/main/ets/services/BackgroundKeepAlive.ets'), 'utf8')
assert.ok(bgEts.includes('createNetConnection') && !bgEts.includes('startBackgroundRunning') && !bgEts.includes('DATA_TRANSFER'))
const indexEts = readFileSync(resolve('entry/src/main/ets/pages/Index.ets'), 'utf8')
// Run the actual sheet actions with a stub transport. Never submit a terminal prompt.
{
  const picker = await load('entry/src/main/ets/services/SessionPicker.ets')
  const idle = {phase:'idle',mode:'plan',canControl:true}
  const effort = {phase:'menu',openMenuField:'effort',canControl:true}
  assert.equal(picker.settingMenu(effort),'effort')
  assert.equal(picker.settingMenu({...effort,phase:'approval'}),'')
  assert.equal(picker.settingMenu({phase:'menu'}),'')
  assert.equal(picker.settingHint(effort,'effort',false),'')
  assert.ok(picker.settingHint(effort,'model',false))
  assert.ok(picker.settingHint({...idle,canCycle:false},'mode',true))
  for (const phase of ['busy','draft','approval','menu']) assert.ok(picker.settingHint({...idle,phase},'model',true))
  assert.equal(picker.settingLabel('effort','xhigh'),'超高')
  assert.equal(picker.settingLabel('model','Tenant A'),'Tenant A')
  assert.deepEqual(picker.modeChoices({...idle,availableModes:['manual','plan']}),['manual','plan'])
  const actions=indexEts.slice(indexEts.indexOf('  private openSetting('),indexEts.indexOf('  private async syncSavedMetadataFromCatalog('))
  const built=await build({stdin:{contents:'class Picker {'+actions+'}',loader:'ts'},write:false,target:'es2021'})
  const Picker=runInNewContext(built.outputFiles[0].text+';Picker',{...picker})
  const calls=[], cache=new Map()
  const page=Object.assign(new Picker(),{
    storage:key=>'host-'+key,
    selected:'session',ready:true,screen:idle,exclusive:true,panel:'tools',
    core:{token:'one',get:k=>cache.get(k),async save(k,v){cache.set(k,v)},boundTo:s=>s==='session',async control(op,args){
      calls.push({op,...args})
      if (op==='open') return {menu:{choices:['low','high'],checked:0,revision:'rev'}}
      return {receipt:args.expectedLabel}
    }},
    switchPanel(name){this.panel=name},
    dismiss(){this.panel=''},
    refresh(){this.screen=idle},
    run(job){this.pending=job()}
  })
  page.screen={...idle,phase:'busy'}
  page.openSetting('model')
  assert.equal(page.panel,'tools')
  assert.equal(calls.length,0)
  page.screen=effort
  page.openSetting('effort')
  assert.equal(page.panel,'choices')
  await page.pending
  assert.equal(calls[0].adoptOnly,true)
  page.closePanel()
  await page.pending
  assert.deepEqual(calls.map(c=>c.op),['open','cancel'])
  assert.equal(calls[1].revision,'rev')
  page.openSetting('effort')
  assert.equal(page.choiceData.menu.revision,undefined)
  assert.equal(page.choiceData.menu.choices[1],'high')
  page.closePanel()
  assert.equal(calls.length,2)
  page.openSetting('effort')
  await page.pending
  await page.menuAction(1)
  assert.equal(calls.at(-1).expectedLabel,'high')
  assert.equal(page.panel,'')
  page.openSetting('mode')
  await page.setMode('bypassPermissions')
  assert.equal(page.risk,true)
  assert.equal(calls.length,4)
  await page.setMode('bypassPermissions')
  assert.equal(calls.at(-1).confirmedHighRisk,true)
  page.openSetting('model')
  await page.pending
  page.core.token='new'
  await page.menuAction(1)
  assert.equal(calls.at(-1).op,'open')
  assert.equal(page.panel,'')
  page.screen=idle
  cache.clear()
  const control=page.core.control
  page.core.control=async()=>{throw Error('菜单加载失败')}
  page.openSetting('effort')
  await page.pending
  assert.equal(page.panel,'choices')
  assert.equal(page.issue,'菜单加载失败')
  page.core.control=control
  page.openSetting('effort')
  await page.pending
  assert.equal(page.issue,'')
  assert.equal(page.choiceData.menu.revision,'rev')
  page.closePanel()
  await page.pending
  assert.equal(calls.at(-1).op,'cancel')
  assert.equal(page.panel,'')
  const scope='a'.repeat(64)
  page.screen={...idle,catalogScope:scope,model:'Opus'}
  const options=picker.saveOptions({menu:{choices:['low','high'],revision:'old'},scope},page.screen)
  cache.set(page.optionsKey('effort'),options)
  assert.equal(picker.readOptions(options,'effort',{...page.screen,model:'Sonnet'}).menu,undefined)
  assert.equal(picker.readOptions(options,'effort',{...page.screen,catalogScope:'new'}).menu,undefined)
  assert.equal(picker.readOptions('{','effort',page.screen).menu,undefined)
  assert.equal(picker.readOptions(options,'effort',effort).menu,undefined)
  page.core.control=async(op,args)=>{calls.push({op,...args});return {receipt:args.label}}
  const count=calls.length
  page.openSetting('effort')
  assert.equal(calls.length,count)
  const applying=page.menuAction(1)
  assert.equal(page.panel,'')
  await applying
  assert.equal(calls.length,count+1)
  assert.equal(calls.at(-1).op,'select')
  assert.equal(calls.at(-1).revision,undefined)
  assert.equal(calls.at(-1).label,'high')
  assert.equal(calls.at(-1).model,'Opus')
  page.openSetting('effort')
  page.core.control=async(op,args)=>{calls.push({op,...args});return {menu:{choices:['low','max'],revision:'updated'}}}
  await page.menuAction(1)
  assert.equal(calls.at(-1).op,'cancel')
  assert.equal(calls.at(-1).revision,'updated')
  assert.ok(page.issue.includes('更新'))
  assert.ok(indexEts.includes('this.questionCard(this.question)') && !indexEts.includes('继续选择模型'))
  console.log('PASS session picker, remote menu adoption, cancel, apply, high-risk confirmation and changed session')
}
assert.ok(indexEts.includes('Circle().width(this.d0d)') && indexEts.includes('#D97757'))
assert.ok(indexEts.includes('refreshConversationBtn') && indexEts.includes('manualRefreshConversation') && indexEts.includes('syncSavedMetadataFromCatalog'))
assert.ok(remoteEts.includes("'fastForward': true") || remoteEts.includes("'fastForward':true"))
assert.ok(remoteEts.includes("'reconcileAgents'") && indexEts.includes('activeAgentRefs'))
const {activeAgentRefs}=await load('entry/src/main/ets/desktop/interactions.js')
assert.deepEqual(activeAgentRefs([
  {...agent('start','old','running',{childId:'resumed'}),time:'2026-12-14T01:00:00Z'},
  {...agent('restart','new','running',{childId:'resumed'}),time:'2026-12-14T03:00:00Z'},
  {...agent('notice','foreign','completed',{record:'notice',taskId:'resumed'}),time:'2026-12-14T02:00:00Z'},
]),[{key:'new',childId:'resumed'}])
assert.deepEqual(activeAgentRefs([
  agent('r1','toolu_r1','queued',{record:'spawn',name:'子任务1'}),
  agent('r2','toolu_r1','running',{childId:'child-r1'}),
  agent('r3','toolu_r2','queued',{record:'spawn',name:'子任务2'}),
  agent('r4','toolu_r2','running',{childId:'child-r2'}),
  agent('r5','','completed',{record:'notice',taskId:'child-r2'}),
]),[{key:'toolu_r1',childId:'child-r1'}])
const liveViewEts = readFileSync(resolve('entry/src/main/ets/services/LiveViewActivity.ets'), 'utf8')
assert.ok(liveViewEts.includes("from '@kit.LiveViewKit'") && liveViewEts.includes('startLiveView') && liveViewEts.includes('updateLiveView') && liveViewEts.includes('stopLiveView'))
assert.ok(liveViewEts.includes('claude_buddy.png') && liveViewEts.includes('claude_buddy_stride.png'))
assert.ok(indexEts.includes('syncLiveView') && indexEts.includes('liveViewActivity'))
assert.ok(readFileSync(resolve('entry/src/main/resources/rawfile/claude_buddy.png')).length > 100)
assert.ok(readFileSync(resolve('entry/src/main/resources/rawfile/claude_buddy_stride.png')).length > 100)
console.log('PASS HarmonyOS SSH 1-RTT keepalive, silent network monitor, 3-dot orbital animation, LiveViewKit and cross-client refresh contract')

// Web URL clickable links + ANSI-aware AskUserQuestion + sidebar/new-session contracts
const webBlocks = chatMarkdown('参考 [官方文档](https://docs.example.com/guide) 与裸链https://example.com/a?x=1，代码 `https://api.example.com/v1` 及 [危险](javascript:alert(1))。', root, root)
const webRuns = webBlocks.flatMap(b => b.runs).filter(r => r.href)
assert.deepEqual(webRuns.map(r => [r.text, r.href]), [
  ['官方文档', 'https://docs.example.com/guide'],
  ['https://example.com/a?x=1', 'https://example.com/a?x=1'],
  ['https://api.example.com/v1', 'https://api.example.com/v1'],
])
assert.ok(!webBlocks.flatMap(b => b.runs).some(r => String(r.href || '').startsWith('javascript:')))
const {parseTerminalPromptLines, buildPromptKeystrokes} = await load('entry/src/main/ets/desktop/terminalPrompt.js')
const qStyled = parseTerminalPromptLines(
  [
    ' ← ☐ 主题  ☐ 风格  ✔ Submit →',
    ' 请选择风格？',
    '   1. 极简',
    ' ❯ 2. ',
    ' Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
  ],
  [
    ' ← ☐ 主题  \x1b[7m☐ 风格\x1b[27m  ✔ Submit →',
    ' 请选择风格？',
    '   1. 极简',
    ' ❯ 2. ',
    ' Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
  ],
)
assert.equal(qStyled?.activeTabIndex, 1)
assert.deepEqual(qStyled?.tabs?.map(t => t.active), [false, true, false])
assert.deepEqual(buildPromptKeystrokes(qStyled, {type: 'prevTab'}).map(s => s.data), ['\x1b[A', '\x1b[D'])
assert.deepEqual(buildPromptKeystrokes(qStyled, {type: 'skip'}).map(s => s.data), ['\x1b[A', '\x1b[C'])
assert.ok(!indexEts.includes("'待恢复'") && !indexEts.includes('"待恢复"'))
assert.ok(indexEts.includes('promptSkipButton') && indexEts.includes('promptPrimaryButton') && indexEts.includes('fallbackPromptCard') && indexEts.includes('openLink'))
assert.ok(remoteEts.includes('launch managed') && remoteEts.includes('promptStyledLines'))
console.log('PASS HarmonyOS clickable web URLs, ANSI AskUserQuestion tab switching, sidebar icon cleanup and fast launch contract')

// Rich rendering blocks (Mermaid, Diff, GitHub Alerts, Inline Image, Details, Tasks, Footnotes, CSV, JSON, ANSI)
const richMd = [
  '> [!WARNING] 关键提醒',
  '> 请先备份数据再执行迁移。',
  '',
  '```mermaid',
  'graph LR',
  '  A[Client] --> B[Server]',
  '```',
  '',
  '```diff',
  '@@ -1,2 +1,2 @@',
  '-const timeout = 1000',
  '+const timeout = 3000',
  ' return timeout',
  '```',
  '',
  '```csv',
  'name,score',
  'Alice,98',
  'Bob,91',
  '```',
  '',
  '```json',
  '{"status":"ok","items":[1,2]}',
  '```',
  '',
  '- [x] 已完成任务',
  '- [ ] 待处理任务',
  '',
  '这里有脚注[^1]。',
  '',
  '[^1]: 脚注说明内容',
  '',
  '<details>',
  '<summary>展开查看日志</summary>',
  '',
  '内部折叠正文',
  '</details>',
  '',
  '![架构图](docs/arch.png)',
].join('\n')
const richBlocks = chatMarkdown(richMd, root, root)
assert.ok(richBlocks.some(b => b.kind === 'callout' && b.alertKind === 'warning' && b.alertTitle === '关键提醒'))
assert.ok(richBlocks.some(b => b.kind === 'mermaid' && b.rawText.includes('graph LR')))
const diffBlk = richBlocks.find(b => b.kind === 'diff')
assert.ok(diffBlk && diffBlk.diffAdded === 1 && diffBlk.diffRemoved === 1 && diffBlk.diffRows.some(r => r.kind === 'add' && r.segments?.some(s => s.changed && s.text.includes('3000'))))
const csvBlk = richBlocks.find(b => b.kind === 'code' && b.language === 'csv')
assert.ok(csvBlk && csvBlk.cells.length === 3 && csvBlk.tableMeta === '2 行 · 2 列')
const jsonBlk = richBlocks.find(b => b.kind === 'code' && b.language === 'json')
assert.ok(jsonBlk && jsonBlk.jsonSummary === '对象 · 2 键' && jsonBlk.jsonNodes.length >= 4)
assert.ok(richBlocks.some(b => b.taskChecked === true) && richBlocks.some(b => b.taskChecked === false))
assert.ok(richBlocks.some(b => b.kind === 'footnote' && b.prefix === '[1]'))
assert.ok(richBlocks.some(b => b.kind === 'details' && b.summary === '展开查看日志' && b.bodyMarkdown.includes('内部折叠正文')))
assert.ok(richBlocks.some(b => b.kind === 'image' && b.imageHref === 'docs/arch.png' && b.imageAlt === '架构图'))
const {parseAnsiSegments, hasAnsiCodes} = await load('entry/src/main/ets/desktop/references.js')
assert.equal(hasAnsiCodes('\x1b[32mOK\x1b[0m'), true)
const ansiSegs = parseAnsiSegments('\x1b[1;31mFAIL\x1b[0m done')
assert.equal(ansiSegs[0].text, 'FAIL')
assert.equal(ansiSegs[0].style.fgPalette, 1)
assert.equal(ansiSegs[0].style.bold, true)
assert.ok(readFileSync(resolve('entry/src/main/resources/rawfile/mermaid.min.js')).length > 100000)
assert.ok(readFileSync(resolve('entry/src/main/resources/rawfile/mermaid_viewer.html'), 'utf8').includes('renderMermaidDiagram'))
console.log('PASS HarmonyOS rich rendering blocks (Mermaid, Diff, Alerts, Image, Details, Tasks, Footnotes, CSV, JSON, ANSI)')

// Mac-parity regressions: multi-turn turnStats persistence, thinkingSummary folding, focusPhrase pill,
// duplicate prose dedupe, background shell tracking, terminalIdle zeroing, directSteer, and LiveView nodeIcons.
const turn1AndPendingTurn2 = [
  ...doneTurn,
  {kind:'user',id:'t2:u',text:'开始第二轮',time:'2026-12-05T09:01:00.000Z'},
  {kind:'start',id:'t2:s1',tool:'t2-1',name:'Read',text:'foo.ts',time:'2026-12-05T09:01:02.000Z'},
]
// While Turn 1 is still the last record but user already sent a new pending turn (sentEchoes.length > 0), Turn 1 keeps turnStats.
const beforeSyncRows = conversationRows(doneTurn, true, true, {}, '', true, false, true)
const beforeSyncFinal = beforeSyncRows.find(r => r.id === 'tm:final')
assert.equal(beforeSyncFinal?.turnStats?.totalTokens, 3620)
assert.equal(beforeSyncFinal?.turnStats?.finishedAt, Date.parse('2026-12-05T09:00:22.500Z'))
// Once Turn 2 enters records and runs actively, Turn 1 MUST still retain its exact turnStats without bleeding Turn 2 data.
const twoTurnRows = conversationRows(turn1AndPendingTurn2, true, true, {}, '', true, false, false)
const turn1Reply = twoTurnRows.find(r => r.id === 'tm:final')
assert.equal(turn1Reply?.turnStats?.totalTokens, 3620)
assert.equal(turn1Reply?.turnStats?.finishedAt, Date.parse('2026-12-05T09:00:22.500Z'))
assert.equal(twoTurnRows.at(-1).kind, 'live-work')

// Only structured thinking summaries become the live focus phrase.
const focusAndDupe = [
  {kind:'user',id:'fp:u',text:'检查代码',time:'2026-12-05T10:00:00.000Z'},
  {kind:'assistant',id:'fp:f1',text:'Locating MR path and imports',thinkingSummary:true,time:'2026-12-05T10:00:01.000Z'},
  {kind:'assistant',id:'fp:f2',text:'Inventory shared temp directory · 14s',thinkingSummary:true,time:'2026-12-05T10:00:02.000Z'},
  {kind:'assistant',id:'fp:f3',text:'Inspecting glass bridge and CSS',thinkingSummary:true,time:'2026-12-05T10:00:03.000Z'},
  {kind:'assistant',id:'fp:p1',text:'先看回归结果。',time:'2026-12-05T10:00:04.000Z'},
  {kind:'assistant',id:'fp:p2',text:'先看回归结果。',time:'2026-12-05T10:00:04.500Z'},
  {kind:'start',id:'fp:s1',tool:'fp-t1',name:'Bash',text:'npm test',time:'2026-12-05T10:00:05.000Z'},
]
const focusLiveRows = conversationRows(focusAndDupe, true, true, {})
assert.equal(focusLiveRows.filter(r => r.kind === 'assistant').length, 1)
for (const busy of [true,false,true,false]) {
  const redraw = conversationRows(focusAndDupe,busy,true,{},'',busy,false)
  assert.equal(redraw.at(-1).focusPhrase, focusLiveRows.at(-1).focusPhrase)
  assert.equal(redraw.at(-1).id,focusLiveRows.at(-1).id)
}
assert.equal(focusLiveRows.at(-1).focusPhrase, 'Inspecting glass bridge and CSS')
const timedFocusOnly = conversationRows([
  {kind:'user',id:'tf:u',text:'盘点目录',time:'2026-12-05T10:00:00.000Z'},
  {kind:'assistant',id:'tf:f1',text:'Inventory shared temp directory · 14s',thinkingSummary:true,time:'2026-12-05T10:00:02.000Z'},
  {kind:'start',id:'tf:s1',tool:'tf-t1',name:'Bash',text:'ls /tmp',time:'2026-12-05T10:00:03.000Z'},
], true, true, {})
assert.equal(timedFocusOnly.filter(r => r.kind === 'assistant').length, 0)
assert.equal(timedFocusOnly.at(-1).focusPhrase, 'Inventory shared temp directory')
const focusDoneRows = conversationRows([
  ...focusAndDupe,
  {kind:'result',id:'fp:r1',tool:'fp-t1',text:'ok',time:'2026-12-05T10:00:10.000Z'},
  {kind:'assistant',id:'fp:ts',text:'总结一下结果。',thinkingSummary:true,time:'2026-12-05T10:00:11.000Z'},
  {kind:'assistant',id:'fp:final1',text:'全部通过。',time:'2026-12-05T10:00:12.000Z'},
  {kind:'assistant',id:'fp:final2',text:'全部通过。',time:'2026-12-05T10:00:12.100Z'},
  {kind:'end',id:'fp:end',text:'',time:'2026-12-05T10:00:13.000Z'},
], false, true, {})
assert.deepEqual(focusDoneRows.map(r => r.kind), ['user', 'process', 'assistant'])
assert.equal(focusDoneRows[2].text, '全部通过。')

// Background shell lifecycle (background Bash -> running live-agents -> TaskStop/notice clears; terminalIdle zeroes stale counts).
const bgShellEvents = [
  {kind:'user',id:'sh:u',text:'跑回归',time:'2026-12-05T11:00:00.000Z'},
  {kind:'start',id:'sh:s1',tool:'sh-tool-1',name:'Bash',text:'./run-reg.sh',background:true,description:'Run full regression',time:'2026-12-05T11:00:02.000Z'},
  {kind:'result',id:'sh:r1',tool:'sh-tool-1',text:'started',backgroundTaskId:'shell-task-1',time:'2026-12-05T11:00:03.000Z'},
  {kind:'assistant',id:'sh:a1',text:'回归已在后台启动。',time:'2026-12-05T11:00:04.000Z'},
  {kind:'end',id:'sh:e1',text:'',time:'2026-12-05T11:00:05.000Z'},
]
const bgShellLive = conversationRows(bgShellEvents, false, true, {})
assert.equal(bgShellLive.at(-1).kind, 'live-agents')
assert.equal(bgShellLive.at(-1).shellCount, 1)
assert.equal(bgShellLive.at(-1).liveShells[0].label, 'Run full regression')
assert.ok(!bgShellLive.some(r => r.turnStats))
// Authoritative terminalIdle clears stale .jsonl shell count and restores completion stats.
const bgShellIdle = conversationRows(bgShellEvents, false, true, {}, '', false, true)
assert.ok(!bgShellIdle.some(r => r.kind === 'live-agents'))
assert.ok(bgShellIdle.at(-1).turnStats)
// Explicit TaskStop clears the shell cleanly even without terminalIdle.
const bgShellStopped = conversationRows([
  ...bgShellEvents,
  {kind:'start',id:'sh:stop',tool:'sh-stop-1',name:'TaskStop',text:'shell-task-1',time:'2026-12-05T11:01:00.000Z'},
  {kind:'result',id:'sh:stopr',tool:'sh-stop-1',stoppedShellTask:'shell-task-1',text:'stopped',time:'2026-12-05T11:01:01.000Z'},
], false, true, {})
assert.ok(!bgShellStopped.some(r => r.kind === 'live-agents'))

// Direct PTY steer contract on Remote.directSteer
writes.length = 0
Object.assign(connection, {owner:'mobile', token:'attached', identity:'pane', session:'tmux', sid:'sid', extendedKeysEnabled:true})
assert.equal((await connection.directSteer('队列第一条','7:123','ctrl+enter',true,true)).status,'written')
assert.equal(writes.at(-1).at(-1),'\x18\r')
writes.length = 0
const steerDefault = await connection.directSteer('马上改用方案B', '7:123')
assert.equal(steerDefault.status, 'written')
assert.deepEqual(writes.map(w => w.at(-1)), ['\x1b[200~马上改用方案B\x1b[201~', '\x18\x13'])
writes.length = 0
// Mobile IME / voice input often adds leading/trailing spaces, CRLF, tabs, NBSP, or zero-width chars; steer must normalize cleanly.
const steerTrimmed = await connection.directSteer(' right, MacOS\tplan\u00a0now\u200b \r\n', '7:123')
assert.equal(steerTrimmed.status, 'written')
assert.deepEqual(writes.map(w => w.at(-1)), ['\x1b[200~right, MacOS  plan now\x1b[201~', '\x18\x13'])
writes.length = 0
const steerCtrlEnter = await connection.directSteer('改用ctrl+enter', '7:123', 'ctrl+enter', true)
assert.equal(steerCtrlEnter.status, 'written')
assert.deepEqual(writes.map(w => w.at(-1)), ['\x1b[200~改用ctrl+enter\x1b[201~', '\x1b[13;5u'])
writes.length = 0
assert.equal((await connection.directSteer('/compact', '7:123')).status, 'unavailable')
assert.equal((await connection.directSteer('bad\x07ctrl', '7:123')).status, 'unavailable')
assert.equal((await connection.directSteer('see [Pasted text #1 +2 lines]', '7:123')).status, 'unavailable')
assert.equal(writes.length, 0)
// Queue payload construction must trim leading/trailing whitespace & CRLF (matching Mac RemoteComposer)
assert.equal(messageWithAttachments(' right, MacOS \r\n', []), 'right, MacOS')
assert.equal(messageWithAttachments('   \n  ', [file]), '"' + file.path.replace(/"/g, '\\"') + '"')

// HarmonyOS UI & service contract assertions (docked queue tray, focus pill, process ForEach key, LiveView single textColor & backoff, LocalStore schema v2)
assert.ok(indexEts.includes("id('dockedQueueTray')") && indexEts.includes("id('queuedSteer-'") && indexEts.includes("id('liveFocusPill')"))
assert.ok(indexEts.includes("String(m.expanded) + ':' + m.text"))
assert.ok(indexEts.includes('lastUserSendAt') && indexEts.includes('questionMissCount') && indexEts.includes('directSteer') && indexEts.includes('normalizeSteerText'))
assert.ok(liveViewEts.includes("event: 'PROGRESS'") && liveViewEts.includes('CAPSULE_TYPE_TEXT'))
assert.ok(!liveViewEts.includes('nodeIcons: []') && !liveViewEts.includes('CAPSULE_TYPE_TIMER'))
assert.ok(!liveViewEts.includes("textColor: '#FF6B7280'"))
const localStoreEts = readFileSync(resolve('entry/src/main/ets/services/LocalStore.ets'), 'utf8')
assert.ok(localStoreEts.includes('backgroundTaskId') && localStoreEts.includes('stoppedShellTask') && localStoreEts.includes('CACHE_SCHEMA_VERSION'))
console.log('PASS Mac-parity HarmonyOS regressions (turnStats persistence, process duration key, focus pill, dedupe, bg shells, directSteer normalization, LiveView primary.content & backoff)')

if (ios) {
  const math = runInNewContext(readAsset(new URL('../../ios/App/MathEngine.txt',import.meta.url),'utf8')+';HarmonyMath')
  for (const dark of [false,true]) {
    for (const display of [false,true]) {
      const color = dark ? '#F0F0F0' : '#1A1A1A'
      const formula = String.raw`\sum_{i=1}^{n} i=\frac{n(n+1)}{2}`
      const result = math.renderLatexToSvg(formula,display,color)
      assert.deepEqual(JSON.parse(JSON.stringify(result)),renderLatexToSvg(formula,display,color))
    }
  }
  const text = ['说明',...mixedAtts.map(file=>'"'+file.path+'"')].join(' ')
  assert.deepEqual(Array.from(ios.attachmentPresentation(text,'/workspace/a').files,file=>file.displayName),
    mixedAtts.map((_,i)=>attachmentDisplayName(mixedAtts,i)))
  console.log('MATCHED iOS/Harmony formula SVG and mixed attachment labels')
}

if (ios) console.log('MATCHED iOS/Harmony transcript projections:',comparisons)
