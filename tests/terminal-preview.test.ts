import {describe,expect,it} from 'vitest'
import {Terminal} from '@xterm/xterm'
import {filterDuplicateLiveAssistantParts,isTransientFocusPhrase,readTerminalPreviewScreen,reconcileTerminalPreview,splitLiveAssistantParts,TerminalPreviewTracker} from '../src/renderer/utils/terminalPreview'
import type {ConversationEvent} from '../src/shared/conversation'

const esc='\x1b['
const row=(n:number,text:string)=>esc+n+';1H'+esc+'2K'+text
const status=(text:string)=>esc+'38;5;209m✻'+esc+'0m '+text
const content=(rows:string[],footer='? for shortcuts',draft='')=>esc+'2J'+
  [...rows,'──────────','❯ '+draft,'──────────',footer].map((text,i)=>row(i+1,text)).join('')
const event=(id:string,kind:ConversationEvent['kind'],text='',name?:string):ConversationEvent=>({id,kind,text,name,time:'',cwd:'/'})

function fixture(){
  const term=new Terminal({allowProposedApi:true,rows:18,cols:100,scrollback:80})
  const tracker=new TerminalPreviewTracker()
  const write=(data:string)=>new Promise<void>(resolve=>term.write(data,resolve))
  async function draw(data:string){
    await write(data)
    return tracker.draw(readTerminalPreviewScreen(term))
  }
  return {term,tracker,write,draw}
}

describe('终端对话预览',()=>{
  it('同一句英文进度在标记变色、变暗和重绘时保持，原生隐藏及新轮次不沿用',async()=>{
    const {term,draw}=fixture()
    try{
      await draw(content(['● Previous']))
      const phrase='Checking existing tests'
      for(const style of ['',esc+'2m',esc+'38;5;209m','']){
        const preview=await draw(content(['● Previous','❯ test',style+'●'+esc+'0m '+phrase+' · summary',status('Working…')],'esc to interrupt'))
        expect(preview?.parts).toEqual([{kind:'assistant',text:phrase}])
      }
      const hidden=await draw(content(['● Previous','❯ test',esc+'8m● '+phrase+esc+'0m',status('Working…')],'esc to interrupt'))
      expect(hidden?.parts).toEqual([])
      const next=await draw(content(['● Previous','❯ test','❯ next','● New answer.']))
      expect(next?.parts.some(p=>p.kind==='assistant'&&p.text===phrase)).toBe(false)
    }finally{term.dispose()}
  })

  it('编号与自定义具名窗格上边框允许渲染终端活动状态，并拒绝宽度不匹配边框',async()=>{
    const {term,write}=fixture()
    try{
      term.resize(134,18)
      const top='─'.repeat(125)+' 会话 3 ─'
      const screen=[status('Thinking…'),top,'❯\xa0','─'.repeat(134),'  fable-5-2 · $0.00 · 5h 1%',
        '  ⏵⏵ bypass permissions on (shift+tab to cycle)']
      await write(screen.map((line,i)=>row(i+1,line)).join(''))
      expect(readTerminalPreviewScreen(term)?.status).toBe('✻ Thinking…')
      await write(row(2,'─'.repeat(127)+' test ─'))
      expect(readTerminalPreviewScreen(term)?.status).toBe('✻ Thinking…')
      await write(row(2,top.replace('会话 3','超长文档 3')))
      expect(readTerminalPreviewScreen(term)).toBeUndefined()
    }finally{term.dispose()}
  })
  it('只显示连接建立后的正文、工具阶段和带样式的原生状态原文',async()=>{
    const {term,draw,tracker}=fixture()
    try{
      const old=['❯ 前一轮','● 旧回复']
      await draw(content([...old,'✻ 假状态… (99s…)'],'? for shortcuts','还没提交'))
      expect(await draw(content([...old,'✻ 假状态… (100s…)']))).toBeUndefined()
      tracker.arm()
      await draw(content(old))
      const first=await draw(content([...old,'❯ 本轮','● 新答案片段',status('抛光中… (12s…)')],'esc to interrupt','草稿'))
      expect(first).toMatchObject({prompt:'本轮',status:'✻ 抛光中… (12s…)',parts:[{kind:'assistant',text:'新答案片段'}]})
      const next=await draw(content([...old,'❯ 本轮','● 新答案片段已增长','● Bash(命令参数)','  ⎿   工具原始输出',
        '∴ 隐藏思考','  思考续行','● 第二段',status('Working… (17s… · 412 tokens)')],'esc to interrupt','草稿'))
      expect(next?.parts).toEqual([{kind:'assistant',text:'新答案片段已增长'},{kind:'tool',name:'Bash'},{kind:'assistant',text:'第二段'}])
      expect(next?.thinking).toBe('隐藏思考\n思考续行')
      expect(next?.status).toBe('✻ Working… (17s… · 412 tokens)')
      const ended=tracker.stop()
      expect(ended?.status).toBeUndefined()
      expect((await draw(row(10,status('Working… (18s…)'))))?.status).toBeUndefined()
    }finally{term.dispose()}
  })

  it('普通屏和备用屏各自有锚点，失去锚点或回滚时剔除正文',async()=>{
    const {term,draw}=fixture()
    try{
      await draw(content(['● 普通屏旧回复']))
      expect(await draw(esc+'?1049h'+content(['● 备用屏初始旧回复',status('Thinking… (10s…)')]))).toBeUndefined()
      await draw(content(['● 备用屏初始旧回复']))
      expect((await draw(content(['● 备用屏初始旧回复','❯ 新问题','● 新回应',status('Thinking… (1s…)')])) )?.parts)
        .toEqual([{kind:'assistant',text:'新回应'}])
      expect((await draw(content(['● 没有边界的替换画面',status('Thinking… (2s…)')])) )?.parts).toEqual([])
      await draw(esc+'?1049l'+Array.from({length:36},(_,i)=>'原生终端滚动 '+i+'\r\n').join(''))
      term.scrollLines(-10)
      expect(readTerminalPreviewScreen(term)).toBeUndefined()
    }finally{term.dispose()}
  })

  it('权限界面不泄漏状态与正文，并按同轮正式事件逐项替换',async()=>{
    const {term,draw}=fixture()
    try{
      await draw(content(['● 历史']))
      const preview=await draw(content(['● 历史','❯ 本轮','● 正式正文片段继续增长','● Read(隐藏参数)','● 下个片段',
        status('Thinking… (12s…)')]))
      const user=event('user','user','本轮'),assistant=event('assistant','assistant','正式正文片段继续增长')
      expect(reconcileTerminalPreview(preview!,[user,event('partial','assistant','正式正文片段')]))
        .toEqual([{kind:'assistant',text:'继续增长'},{kind:'tool',name:'Read'},{kind:'assistant',text:'下个片段'}])
      expect(reconcileTerminalPreview(preview!,[user,assistant])).toEqual([{kind:'tool',name:'Read'},{kind:'assistant',text:'下个片段'}])
      expect(reconcileTerminalPreview(preview!,[user,assistant,event('tool','start','','Read')]))
        .toEqual([{kind:'assistant',text:'下个片段'}])
      expect(reconcileTerminalPreview(preview!,[user,assistant,event('end','end')])).toBeUndefined()
      expect(reconcileTerminalPreview({round:Symbol(),active:false,parts:[],thinking:undefined,status:undefined},[])).toBeUndefined()
      expect(reconcileTerminalPreview({round:Symbol(),active:false,parts:[{kind:'assistant',text:'未匹配残留'}]},[event('end','end')])).toBeUndefined()
      expect((await draw(content(['● 历史','❯ 本轮','Do you want to proceed?',status('Thinking… (13s…)')],
        'Esc to deny')))).toMatchObject({parts:[],status:undefined})
    }finally{term.dispose()}
  })

  it('同一活动在列宽变化后仍显示原生状态，正文重新等待锚点',async()=>{
    const {term,draw,tracker}=fixture()
    try{
      await draw(content(['● 历史']))
      tracker.arm(true)
      const first=await draw(content(['● 历史','● 正在生成的正文',status('Custom… (4s…)')]))
      expect(first?.status).toBe('✻ Custom… (4s…)')
      term.resize(105,18)
      const resized=await draw(content(['● 历史','● 重排后的正文',status('Custom… (5s…)')]))
      expect(resized).toMatchObject({status:'✻ Custom… (5s…)',parts:[]})
      expect((await draw(row(3,status('Custom… (6s…)'))))?.status).toBe('✻ Custom… (6s…)')
    }finally{term.dispose()}
  })

  it('浅色主题黑字正文、底部 Auto-update 常驻提示与 spinner 附注均不阻塞实时预览',async()=>{
    const {term,draw,tracker}=fixture()
    try{
      term.resize(134,24)
      const borderLine=esc+'37m'+'─'.repeat(134)+esc+'0m'
      const updateNotice=esc+'54C'+esc+'31;22m✘ Auto-update failed · Try '+esc+'1mclaude doctor'+esc+'22m or '+esc+'1mnpm i -g @anthropic-ai/claude-code'+esc+'0m  '
      const renderReal=(bodyRows:string[],footerRight='(shift+tab to cycle)')=>esc+'?1049h'+esc+'2J'+
        bodyRows.map((line,i)=>row(i+1,line)).join('')+
        row(18,updateNotice)+
        row(19,borderLine)+
        row(20,'❯\xa0')+
        row(21,borderLine)+
        row(22,'  '+esc+'30;2mopus-5-5 · ctx 57% · $26.78 · 5h 5%'+esc+'0m')+
        row(23,'  '+esc+'31m⏵⏵ bypass permissions on'+esc+'30;2m '+footerRight+esc+'0m')
      const prior=[
        '  - 01_sample_report.docx',
        esc+'30;2m✻'+esc+'0m '+esc+'30;2mBaked for 41m 54s · done 12:59 PM'+esc+'0m',
      ]
      expect(await draw(renderReal(prior))).toBeUndefined()
      const armed=tracker.arm(false,'好的，先这样，我先仔细看看')
      const busy=await draw(renderReal([
        ...prior,
        esc+'47;23;22m❯ 好的，先这样，我先仔细看看'+' '.repeat(40)+esc+'0m',
        esc+'30m●'+esc+'1C'+esc+'0m好的，你先看，有意见直接说改哪份、哪一节就行。',
        '  看的时候可以优先核这几处：',
        esc+'38;5;209m∗'+esc+'0m '+esc+'38;5;209mPondering… (4s · thinking)'+esc+'0m',
        '  ⎿  Tip: Run /compact when context is high',
      ],'· esc to interrupt'))
      expect(busy?.round).toBe(armed.round)
      expect(busy?.active).toBe(true)
      expect(busy?.prompt).toBe('好的，先这样，我先仔细看看')
      expect(busy?.status).toBe('∗ Pondering… (4s · thinking)')
      expect(busy?.parts).toEqual([{kind:'assistant',text:'好的，你先看，有意见直接说改哪份、哪一节就行。\n看的时候可以优先核这几处：'}])
    }finally{term.dispose()}
  })

  it('前缀锚点失效但存在新已提交提示行时可自动重建锚点，无 spinner 时仍保持 active 忙碌态',async()=>{
    const {term,draw,tracker}=fixture()
    try{
      await draw(content(['● 上一轮旧回复','transient notice that vanishes']))
      tracker.arm(false,'帮我核对表格')
      const busyOnly=await draw(content(['❯ 帮我核对表格'],'esc to interrupt'))
      expect(busyOnly?.active).toBe(true)
      expect(busyOnly?.status).toBeUndefined()
      expect(busyOnly?.prompt).toBe('帮我核对表格')
      expect(busyOnly?.parts).toEqual([])
      const streaming=await draw(content([
        '❯ 帮我核对表格',
        '∴ 正在比对原表与新口径',
        esc+'30m●'+esc+'0m 已经开始核对。',
        status('Working… (3s…)'),
      ],'esc to interrupt'))
      expect(streaming?.thinking).toBe('正在比对原表与新口径')
      expect(streaming?.status).toBe('✻ Working… (3s…)')
      expect(streaming?.parts).toEqual([{kind:'assistant',text:'已经开始核对。'}])
    }finally{term.dispose()}
  })

  it('后台子智能体运行期间主回合已 Stop，子智能体结束后主会话自动续跑能立即解锁实时预览',async()=>{
    const {term,draw,tracker}=fixture()
    try{
      // 1. 主回合派发两个后台子智能体后结束（Stop -> tracker.stop()），但底栏仍显示 2 running，且框上方有瞬态 agent 栏
      await draw(content(['● 历史消息']))
      tracker.arm(false,'派发校验')
      const waiting=['● 历史消息','❯ 派发校验','● 已派发两个子智能体独立校验。',esc+'30;2m  2 local agents · ↓ to manage'+esc+'0m']
      await draw(content(waiting,'esc to cancel · 2 running'))
      tracker.stop()
      // 停留帧不应误唤醒
      const stillWaiting=await draw(content(waiting,'esc to cancel · 2 running'))
      expect(stillWaiting?.active).toBe(false)
      expect(stillWaiting?.status).toBeUndefined()
      // 2. 子智能体结束，瞬态 2 local agents 行消失，主会话在无新 ❯ 提示行情况下自动续跑并流式输出
      const resumed=await draw(content([
        '● 历史消息',
        '❯ 派发校验',
        '● 已派发两个子智能体独立校验。',
        '● 两个子智能体均已完成校验，结论如下：',
        status('Synthesizing… (2s…)'),
      ],'esc to interrupt'))
      expect(resumed?.active).toBe(true)
      expect(resumed?.status).toBe('✻ Synthesizing… (2s…)')
      expect(resumed?.parts).toEqual([{kind:'assistant',text:'两个子智能体均已完成校验，结论如下：'}])
    }finally{term.dispose()}
  })

  it('Claude Code 折叠工具汇总行（Running 1 shell command... / Searched for ...）不混入正文也不泄漏残留',async()=>{
    const {term,draw,tracker}=fixture()
    try{
      await draw(content(['● 历史']))
      tracker.arm(false,'检查字层')
      const preview=await draw(content([
        '● 历史',
        '❯ 检查字层',
        '● 测量结论：原片最接近常规体。',
        '',
        '  Searched for 1 pattern, ran 5 shell commands',
        '● 正在重出分镜图并检查小字。',
        '',
        '  Running 1 shell command...',
        status('Germinating... (14m 57s · ↓ 46.6k tokens)'),
      ],'esc to interrupt'))
      expect(preview?.parts).toEqual([
        {kind:'assistant',text:'测量结论：原片最接近常规体。'},
        {kind:'tool',name:undefined},
        {kind:'assistant',text:'正在重出分镜图并检查小字。'},
        {kind:'tool',name:'Bash'},
      ])
      // 两条正文已落盘 .jsonl 后，reconcile 不应留下 "Running 1 shell command..." 作为正文
      const reconciled=reconcileTerminalPreview(preview!,[
        event('u1','user','检查字层'),
        event('a1','assistant','测量结论：原片最接近常规体。'),
        event('a2','assistant','正在重出分镜图并检查小字。'),
      ])
      expect(reconciled?.filter(p=>p.kind==='assistant')).toEqual([])
    }finally{term.dispose()}
  })

  it('正文下接 Resuming agent 不误杀正文，续跑重锚与 Markdown 差异不会导致正文重复渲染',async()=>{
    const {term,draw,tracker}=fixture()
    try{
      await draw(content(['● 历史']))
      tracker.arm(false,'继续校验')
      const preview=await draw(content([
        '● 历史',
        '❯ 继续校验',
        '● Agent "Data review" finished · 2m 3s',
        '● 第 1 页的四条说明现在都对准了各自那一行。请两位复核人确认最终版。',
        '  ⎿  Resuming agent a19491e',
        '  ⎿  Resuming agent a60c7b8',
        '● Regression passes. Merging into main.',
        status('Working… (5s…)'),
      ],'esc to interrupt'))
      expect(preview?.parts).toEqual([
        {kind:'tool',name:'Agent'},
        {kind:'assistant',text:'第 1 页的四条说明现在都对准了各自那一行。请两位复核人确认最终版。'},
        {kind:'assistant',text:'Regression passes. Merging into main.'},
      ])

      // 模拟后台回归测试完毕后 preview.round 重建，after 落在上一句正文的 end_turn 处：
      // 已落盘的上一句（即使带 Markdown 标记）也必须被精准去重，仅保留最新续跑正文！
      const u1=event('u1','user','继续校验')
      const a1=event('a1','assistant','第 1 页的四条说明现在都对准了各自那一行。请两位**复核人**确认最终版。')
      const e1=event('e1','end')
      const reconciledAfterResume=reconcileTerminalPreview(preview!,[u1,a1,e1],e1)
      expect(reconciledAfterResume?.filter(p=>p.kind==='assistant')).toEqual([
        {kind:'assistant',text:'Regression passes. Merging into main.'},
      ])

      // 中间 end_turn 后若已有续写正文，reconcile 不提前终止预览
      const a2=event('a2','assistant','Regression passes. Merging into main.')
      const continued=reconcileTerminalPreview(
        {...preview!,parts:[{kind:'assistant',text:'Regression passes. Merging into main.'},{kind:'assistant',text:'正在打包发布。'}]},
        [u1,a1,e1,a2],
        e1,
      )
      expect(continued).toEqual([{kind:'assistant',text:'正在打包发布。'}])

      // 渲染层最后防线：已出现在当前轮次中的正文和连续重复片段全部过滤
      const filtered=filterDuplicateLiveAssistantParts(
        [
          {kind:'assistant',text:'第 1 页的四条说明现在都对准了各自那一行。请两位复核人确认最终版。'},
          {kind:'assistant',text:'Regression passes. Merging into main.'},
          {kind:'assistant',text:'Regression passes. Merging into main.'},
        ],
        [u1,a1],
      )
      expect(filtered).toEqual([{kind:'assistant',text:'Regression passes. Merging into main.'}])

      // 终端行尾附带 `· summary` 的摘要正文在预览中自动剥离标记，并与 .jsonl thinkingSummary 无缝去重
      const summaryPreview=await draw(content([
        '● 历史',
        '❯ 继续校验',
        '● 浅色改版效果符合预期，接下来跑回归。   · summary',
        status('Working… (6s…)'),
      ],'esc to interrupt'))
      expect(summaryPreview?.parts).toEqual([
        {kind:'assistant',text:'浅色改版效果符合预期，接下来跑回归。'},
      ])
      expect(reconcileTerminalPreview(summaryPreview!,[
        u1,
        {...event('s1','assistant','浅色改版效果符合预期，接下来跑回归。'),thinkingSummary:true},
      ])).toEqual([])
    }finally{term.dispose()}
  })

  it('识别瞬时英文进度短语并收敛到单行原位聚焦胶囊，不误伤正式中英文回复',()=>{
    expect(isTransientFocusPhrase('Locating MR path and imports')).toBe(true)
    expect(isTransientFocusPhrase('Inspecting macOS fullscreen glass bridge, CSS, and git history')).toBe(true)
    expect(isTransientFocusPhrase('Reading src/main/index.ts and macos/Glass.swift...')).toBe(true)
    expect(isTransientFocusPhrase('Checking existing tests…')).toBe(true)

    expect(isTransientFocusPhrase('Everything looks good')).toBe(false)
    expect(isTransientFocusPhrase('Testing is complete.')).toBe(false)
    expect(isTransientFocusPhrase('Regression passes. Merging into main.')).toBe(false)
    expect(isTransientFocusPhrase('浅色改版效果符合预期，接下来跑回归。')).toBe(false)
    expect(isTransientFocusPhrase('Locating MR path\nChecking next line')).toBe(false)
    expect(isTransientFocusPhrase('Debugging')).toBe(false)

    const split=splitLiveAssistantParts([
      {kind:'assistant',text:'我先定位一下相关实现。'},
      {kind:'assistant',text:'Locating MR path and imports'},
      {kind:'assistant',text:'Inspecting route imports and exports'},
    ])
    expect(split).toEqual({
      prose:[{kind:'assistant',text:'我先定位一下相关实现。'}],
      focus:'Inspecting route imports and exports',
    })

    // 带实时计时后缀的任务行归入聚焦短语并剥离跳动计时，避免每秒重绘引发窗口抖动
    expect(isTransientFocusPhrase('Inventory shared temp directory · 14s')).toBe(true)
    expect(isTransientFocusPhrase('Run full regression · 1m 23s · ↓ 14.2k tokens')).toBe(true)
    expect(isTransientFocusPhrase('Explore repo · 5 tool uses · 1.4k tokens · 23s')).toBe(true)
    expect(isTransientFocusPhrase('本轮说明 · 3.6k tokens')).toBe(false)
    expect(isTransientFocusPhrase('结论已确认 · 请查看文档')).toBe(false)
    expect(splitLiveAssistantParts([
      {kind:'assistant',text:'Inventory shared temp directory · 14s'},
    ])).toEqual({
      prose:[],
      focus:'Inventory shared temp directory',
    })
  })

  it('带实时计时后缀的终端任务行（如 · 14s）在中性色与呼吸帧均归为 tool，绝不漏入正文流引发闪跳',async()=>{
    const {term,draw}=fixture()
    try{
      await draw(content(['● 旧记录','❯ 旧问题','● 旧回答'],'? for shortcuts'))
      const p1=await draw(content([
        '● 旧回答',
        '❯ 检查临时目录',
        '● Inventory shared temp directory · 14s',
        '  ◯ general-purpose  Checking temp files · 18s · ↓ 245.8k tokens',
        status('Working… (14s)'),
      ],'esc to interrupt'))
      expect(p1?.parts.filter(p=>p.kind==='assistant')).toEqual([])
      expect(p1?.parts.filter(p=>p.kind==='tool').length).toBeGreaterThanOrEqual(2)

      // 下一秒计时跳变为 · 15s，且穿插真正助手正文时，仅正式正文进入 assistant
      const p2=await draw(content([
        '● 旧回答',
        '❯ 检查临时目录',
        '● 我先盘点共享临时目录。',
        '● Inventory shared temp directory · 15s',
        status('Working… (15s)'),
      ],'esc to interrupt'))
      expect(p2?.parts.filter(p=>p.kind==='assistant')).toEqual([
        {kind:'assistant',text:'我先盘点共享临时目录。'},
      ])
    }finally{term.dispose()}
  })
})
