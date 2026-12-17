import {describe,expect,it} from 'vitest'
import {Terminal} from '@xterm/xterm'
import type {ControlPhase} from '../src/shared/sessionControls'
import {outputDrewMode,queueIdleFromRead,queueInputMatches,readTerminalInputState,readTerminalQuota,readTerminalRuntimeState,sessionFooter,steerSequenceForHint,terminalPhase,usableQueueIdle} from '../src/renderer/utils/sessionFooter'
import {readTerminalPrompt} from '../src/renderer/utils/terminalPrompt'

function viewport(rows:string[],cursorY:number,cursorX=2,cols=150) {
  return {rows:rows.length,cols,buffer:{active:{cursorY,cursorX,baseY:7,getLine:(index:number)=>({
    translateToString:()=>rows[index-7]??'',
    getCell:()=>undefined,
  })}}} as unknown as Pick<Terminal,'rows'|'cols'|'buffer'>
}

describe('从当前终端输出读取已定位的 Claude 状态栏',()=>{
  const prompt=['──────','❯','──────']
  it('识别 134 列的编号会话边框与状态栏',()=>{
    const rows=['─'.repeat(125)+' 会话 3 ─','❯','─'.repeat(134),
      'sonnet-5-5 · ctx 0%','⏵⏵ auto mode on','high · /effort']
    const expected={phase:'idle',model:'claude-sonnet-5-5',percent:0,mode:'auto',effort:'high'}
    expect(sessionFooter(viewport(rows,1,2,134))).toEqual(expected)
    expect(sessionFooter(viewport(rows,5,133,134))).toEqual(expected)
  })
  it('编号与具名边框仍须核对宽度与底栏，审批、草稿和正文不会产生空闲读数',()=>{
    const top='─'.repeat(125)+' 会话 3 ─', bottom='─'.repeat(134)
    expect(sessionFooter(viewport([top,'❯',bottom,'普通正文'],1,2,134))).toBeUndefined()
    expect(sessionFooter(viewport([top,'❯',bottom,'ctx 0%'],3,10,134))).toBeUndefined()
    expect(sessionFooter(viewport([top,'❯',bottom.slice(1),'ctx 0%'],1,2,134))).toBeUndefined()
    expect(sessionFooter(viewport([top.replace('会话 3','超长宽度正文 3'),'❯',bottom,'ctx 0%'],1,2,134))).toBeUndefined()
    expect(sessionFooter(viewport(['─'.repeat(123)+' a─b ─','❯',bottom,'ctx 0%'],1,2,134))).toBeUndefined()
    expect(sessionFooter(viewport([top,'❯ 草稿',bottom,'? for shortcuts'],1,6,134))?.phase).toBe('draft')
    expect(sessionFooter(viewport([top,'❯',bottom,'? for shortcuts','Esc to deny','Esc to interrupt'],1,2,134))?.phase).toBe('approval')
  })
  it('识别任意自定义新建会话标题（ASCII/中文）与淡色建议，不硬编码「会话 N」',async()=>{
    const asciiTop='─'.repeat(105)+' test ─', asciiBottom='─'.repeat(112)
    expect(sessionFooter(viewport([asciiTop,'❯',asciiBottom,'  fable-5-2 · $0.00 · 5h 5%','  ⏵⏵ bypass permissions on (shift+tab to cycle)'],1,2,112)))
      .toEqual({phase:'idle',model:'claude-fable-5-2',mode:'bypassPermissions'})
    const cjkTop='─'.repeat(123)+' 财务分析 ─', cjkBottom='─'.repeat(134)
    expect(sessionFooter(viewport([cjkTop,'❯',cjkBottom,'opus-5-5 · ctx 12%','  ⏸ plan mode on'],1,2,134)))
      .toEqual({phase:'idle',model:'claude-opus-5-5',percent:12,mode:'plan'})
    // 缺少底栏证据的具名边框不产生空闲读数
    expect(sessionFooter(viewport([asciiTop,'❯',asciiBottom,'普通正文'],1,2,112))).toBeUndefined()
    expect(readTerminalInputState(viewport([asciiTop,'❯',asciiBottom,'普通正文'],1,2,112))).toMatchObject({phase:'unknown',emptyPrompt:false})
    const term=new Terminal({allowProposedApi:true,cols:112,rows:10})
    try{
      const raw=[
        asciiTop,
        '\x1b[39m❯\xa0\x1b[2mTry "fix typecheck errors"\x1b[0m',
        asciiBottom,
        '  \x1b[2m\x1b[30mfable-5-2 · $0.00 · 5h 5%\x1b[0m',
        '  \x1b[31m⏵⏵ bypass permissions on\x1b[2m\x1b[30m (shift+tab to cycle)\x1b[0m',
      ].join('\r\n')+'\x1b[2;3H'
      await new Promise<void>(resolve=>term.write(raw,resolve))
      expect(sessionFooter(term)).toEqual({phase:'idle',model:'claude-fable-5-2',mode:'bypassPermissions'})
      expect(readTerminalInputState(term)).toMatchObject({
        phase:'idle',emptyPrompt:true,nativeInput:'idle',suggestionText:'Try "fix typecheck errors"',
      })
    }finally{term.dispose()}
  })
  it('识别压缩后的 0%、原生型号与模式，并排除正文中的旧读数',()=>{
    expect(sessionFooter(viewport(['ctx 100%',...prompt,'sonnet-5-5 · ctx 0%   Not logged in · run /login','⏵⏵ auto mode on'],2)))
      .toEqual({phase:'idle',model:'claude-sonnet-5-5',percent:0,mode:'auto'})
  })
  it('屏幕上的历史输出、重复状态行以及普通命令行均不产生读数',()=>{
    expect(sessionFooter(viewport(['ctx 62%','普通输出',...prompt],1))).toBeUndefined()
    expect(sessionFooter(viewport([...prompt,'ctx 10%','ctx 80%'],1))).toEqual({phase:'idle'})
    expect(sessionFooter(viewport(['──────','PS >','──────','ctx 10%'],1))).toBeUndefined()
  })
  it('保留草稿和正在执行的状态',()=>{
    expect(sessionFooter(viewport(['──────','❯ 草稿','──────','high · /effort'],1,6))).toEqual({phase:'draft',effort:'high'})
    expect(sessionFooter(viewport([...prompt,'esc to interrupt'],1))?.phase).toBe('busy')
  })
  it('审批优先于忙碌，原生菜单、折行取消页脚和占位文字也会拦截写入',()=>{
    expect(sessionFooter(viewport([...prompt,'esc to deny','esc to interrupt'],1))?.phase).toBe('approval')
    expect(sessionFooter(viewport([...prompt,'Enter to save · Esc to cancel'],1))?.phase).toBe('menu')
    expect(sessionFooter(viewport([...prompt,'←/→ to adjust · s to save for this session · Esc','  to cancel'],1,2,68))?.phase).toBe('menu')
    expect(readTerminalInputState(viewport([...prompt,'←/→ to adjust · s to save for this session · Esc','  to cancel'],1,2,68))).toMatchObject({phase:'menu',emptyPrompt:false})
    expect(sessionFooter(viewport(['──────','❯ 建议内容','──────'],1))?.phase).toBe('draft')
    expect(sessionFooter(viewport(['──────','  ❯','──────'],1))).toBeUndefined()
  })
  it('识别 v2.1.332 上边框之上的推理强度徽章（含自动更新提示尾注）',()=>{
    const top='─'.repeat(105)+' test ─', bottom='─'.repeat(112)
    expect(sessionFooter(viewport([
      '  ◈ max · /effort · ✘ Auto-update failed · Try claude doctor',
      top,'❯',bottom,'  opus-5-5 · $0.00 · 5h 0%','  ⏵⏵ bypass permissions on (shift+tab to cycle)',
    ],2,2,112))).toEqual({phase:'idle',model:'claude-opus-5-5',mode:'bypassPermissions',effort:'max'})
    expect(sessionFooter(viewport([
      '  ◐ medium · /effort',
      top,'❯',bottom,'  sonnet-5-5 · ctx 4%',
    ],2,2,112))).toEqual({phase:'idle',model:'claude-sonnet-5-5',percent:4,effort:'medium'})
  })
  it('用真实 xterm 单元格区分任意淡色建议和同文草稿',async()=>{
    const text='abcdefghijklmnopqrstuvwx'
    async function read(value:string,footer='? for shortcuts',column=3,fence='──────'){
      const term=new Terminal({allowProposedApi:true,cols:100,rows:12})
      try{
        await new Promise<void>(resolve=>term.write(
          ['──────','\x1b[39m❯ '+value,fence,footer].join('\r\n')+`\x1b[2;${column}H`,resolve))
        return sessionFooter(term)?.phase
      }finally{term.dispose()}
    }
    const dim='\x1b[2m'+text+'\x1b[0m'
    expect(await read(dim)).toBe('idle')
    expect(await read('\x1b[2m中文建议🙂\x1b[0m','⏵⏵ auto mode on')).toBe('idle')
    expect(await read(dim,'sonnet-5-5 · ctx 3%')).toBe('idle')
    expect(await read(text)).toBe('draft')
    expect(await read(dim,'无底栏证据')).toBe('draft')
    expect(await read(dim,'? for shortcuts',4)).toBe('draft')
    expect(await read(dim,'? for shortcuts',3,'不是下边框')).toBeUndefined()
    expect(await read('\x1b[2mabcdef\x1b[22mghijkl')).toBe('draft')
    expect(await read('\x1b[2mabcdef\x1b[31mghijkl\x1b[0m')).toBe('draft')
    expect(await read(dim+'普通草稿')).toBe('draft')
    expect(await read(dim,'? for shortcuts\r\nEsc to deny')).toBe('approval')
  })
  it('tmux 将外层光标停在底栏最右列时仍读到 0%，普通正文中的同名内容不能触发',()=>{
    const rows=[...prompt,'sonnet-5-5 · ctx 0%','⏵⏵ auto mode on (shift+tab to cycle)','','']
    expect(sessionFooter(viewport(rows,4,149))).toEqual({phase:'idle',model:'claude-sonnet-5-5',percent:0,mode:'auto'})
    expect(sessionFooter(viewport(rows,4,12))).toBeUndefined()
    expect(sessionFooter(viewport(['历史','❯','正文','ctx 0%','注释'],3,149))).toBeUndefined()
  })
  it('底栏读取两种原生完全访问写法，缺失或冲突时不推断权限',()=>{
    for(const suffix of ['on','mode on'])
      expect(sessionFooter(viewport([...prompt,'⏵⏵ bypass permissions '+suffix+' (shift+tab to cycle)'],1))?.mode).toBe('bypassPermissions')
    expect(sessionFooter(viewport([...prompt,'⏵⏵ bypass permissions on','',''],3,149))?.mode).toBe('bypassPermissions')
    expect(sessionFooter(viewport([...prompt,'⏵⏵ accept edits on'],1))?.mode).toBe('acceptEdits')
    expect(sessionFooter(viewport(['⏵⏵ bypass permissions on',...prompt],2))?.mode).toBeUndefined()
    expect(sessionFooter(viewport([...prompt,'⏵⏵ bypass permissions on','⏸ plan mode on'],1))?.mode).toBeUndefined()
  })
  it('首次底栏必须出现在本连接输出中，已有底栏允许后续局部重画',()=>{
    expect(outputDrewMode('\x1b[8;1H连接完成\x1b[2;3H','bypassPermissions',false)).toBe(false)
    expect(outputDrewMode('旧帮助提示 bypass permissions on','bypassPermissions',false)).toBe(false)
    expect(outputDrewMode('\x1b[4;1H⏵⏵ bypass \x1b[35mpermissions on\x1b[0m','bypassPermissions',false)).toBe(true)
    expect(outputDrewMode('⏵⏵ bypass\x1b[2;3H permissions on','bypassPermissions',false)).toBe(false)
    expect(outputDrewMode('\x1b[4;4Hplan mode on\x1b[K','plan',true)).toBe(true)
    expect(outputDrewMode('\x1b]0;⏵⏵ bypass permissions on\x07','bypassPermissions',false)).toBe(false)
  })
})

describe('发送前的原生闲置回执',()=>{
  const reader=(phase:ControlPhase,at:number)=>({phase,at})

  it('旧回执以及 Stop 或重画产生的空提示都无法解除下一条发送的阻塞',()=>{
    for(const phase of ['busy','approval','draft','menu'] as const){
      const blocked=reader(phase,20)
      expect(terminalPhase(blocked,reader('idle',30),reader('idle',40))).toBe(phase)
      expect(terminalPhase(reader('idle',50),blocked,undefined)).toBe('idle')
      expect(terminalPhase(reader('idle',50),undefined,reader(phase,51))).toBe(phase)
    }
  })
  it('缺失代次和非闲置状态不给回执，共享闲置保留手动发送资格',()=>{
    const shared={phase:'idle',exclusive:false,generation:'7:123'} as const
    const receipt=queueIdleFromRead(shared,'本次连接',100,4100)
    expect(receipt?.exclusive).toBe(false)
    expect(usableQueueIdle(receipt,99,4101)).toBe(true)
    expect(usableQueueIdle(receipt,100,4101)).toBe(false)
    expect(usableQueueIdle(receipt,150,4101)).toBe(false)
    expect(usableQueueIdle(receipt,0,4099)).toBe(false)
    expect(usableQueueIdle(receipt,0,receipt!.expiresAt)).toBe(false)
    expect(queueIdleFromRead({...shared,generation:undefined},'本次连接',100,101)).toBeUndefined()
    expect(queueIdleFromRead({...shared,phase:'unknown'},'本次连接',100,101)).toBeUndefined()
    expect(queueIdleFromRead({...shared,phase:'draft'},'本次连接',100,101)).toBeUndefined()
  })
  it('忙碌回执要求结构证明，只有显式允许时才能领取',()=>{
    const view={phase:'busy',exclusive:true,generation:'7:123',nativeInput:'busy',sendNow:true} as const
    const receipt=queueIdleFromRead(view,'连接',100,500)
    expect(receipt).toMatchObject({nativeInput:'busy',sendNow:true})
    expect(queueInputMatches(receipt,'busy')).toBe(false)
    expect(queueInputMatches(receipt,'busy',true)).toBe(true)
    for(const phase of ['idle','draft','approval','menu','unknown'] as const)
      expect(queueInputMatches(receipt,phase,true)).toBe(false)
    expect(queueIdleFromRead({...view,nativeInput:undefined},'连接',100,500)).toBeUndefined()
    expect(queueIdleFromRead({...view,phase:'approval'},'连接',100,500)).toBeUndefined()
    expect(queueIdleFromRead({...view,sendNow:undefined},'连接',100,500)?.sendNow).toBe(false)
  })
})

describe('0ms 本地终端输入语义检查器与插队键序列',()=>{
  const prompt=['──────','❯','──────']

  it('识别空闲/忙碌空框、原生队列提示、底栏插队键与多行草稿正文',()=>{
    expect(readTerminalInputState(viewport([...prompt,'? for shortcuts'],1,2))).toEqual({
      phase:'idle',emptyPrompt:true,nativeInput:'idle',queuedOnScreen:false,
    })
    expect(readTerminalInputState(viewport([...prompt,'Esc to interrupt · ctrl+enter to send now'],1,2))).toEqual({
      phase:'busy',emptyPrompt:true,nativeInput:'busy',queuedOnScreen:false,sendNowHint:'ctrl+enter',
    })
    expect(readTerminalInputState(viewport(['Queued · Press up to edit',...prompt,'Esc to interrupt · ctrl+x ctrl+s to send now'],2,2))).toEqual({
      phase:'busy',emptyPrompt:true,nativeInput:'busy',queuedOnScreen:true,sendNowHint:'ctrl+x ctrl+s',
    })
    const queued=viewport([...prompt,'Queued · ctrl+x ctrl+s to send now'],1,2)
    expect(sessionFooter(queued)?.phase).toBe('busy')
    expect(readTerminalInputState(queued)).toMatchObject({
      phase:'busy',nativeInput:'busy',emptyPrompt:true,queuedOnScreen:true,sendNowHint:'ctrl+x ctrl+s',
    })
    expect(readTerminalInputState(viewport([...prompt,'Queued · ctrl+enter to send now · Esc to deny'],1,2)).phase).toBe('approval')
    expect(readTerminalInputState(viewport(['──────','❯ 第一行草稿','  第二行草稿','──────','? for shortcuts'],2,12))).toEqual({
      phase:'draft',emptyPrompt:false,queuedOnScreen:false,draftText:'第一行草稿\n第二行草稿',draftLines:2,
    })
    // 审批、菜单与 Vim NORMAL 模式下不得放行 nativeInput 或草稿同步
    const approval=readTerminalInputState(viewport([...prompt,'Esc to deny','Esc to interrupt'],1,2))
    expect(approval).toMatchObject({phase:'approval',emptyPrompt:false})
    expect(approval.nativeInput).toBeUndefined()
    expect(approval.draftText).toBeUndefined()
    const vim=readTerminalInputState(viewport([...prompt,'Esc to interrupt','-- NORMAL --'],1,2))
    expect(vim).toMatchObject({phase:'busy',emptyPrompt:false})
    expect(vim.nativeInput).toBeUndefined()
  })

  it('真实 xterm 单元格在忙碌态存在淡色建议时仍识别为可直通空框，并提取 suggestionText',async()=>{
    const term=new Terminal({allowProposedApi:true,cols:100,rows:12})
    try{
      await new Promise<void>(resolve=>term.write(
        ['──────','\x1b[39m❯ \x1b[2m1）按比例分配\x1b[0m','──────','Esc to interrupt'].join('\r\n')+'\x1b[2;3H',resolve))
      expect(readTerminalInputState(term)).toMatchObject({
        phase:'busy',emptyPrompt:true,nativeInput:'busy',queuedOnScreen:false,suggestionText:'1）按比例分配',
      })
      expect(readTerminalInputState(term).draftText).toBeUndefined()
    }finally{term.dispose()}
  })

  it('tmux 满宽上边框自动换行到 ❯ 行时，仍将 Claude 淡色预填识别为 suggestionText 而非草稿',async()=>{
    const term=new Terminal({allowProposedApi:true,cols:134,rows:12})
    try{
      // 复现真实 tmux 134 列输出：满宽上边框无 \r\n 直接折行到 ❯（使 ❯ 行 isWrapped === true）
      const raw =
        '\x1b[37;22m' + '─'.repeat(134) +
        '\x1b[0m❯\xa0\x1b[2m1）按ULAE1占比；2）可以，你来收集；3）更新\x1b[0m\r\n' +
        '─'.repeat(134) + '\r\n' +
        'opus-5-5 · ctx 34% · $7.59\r\n' +
        '  \x1b[31m⏵⏵ bypass permissions on\x1b[30;2m (shift+tab to cycle)\x1b[0m\x1b[2;3H'
      await new Promise<void>(resolve=>term.write(raw,resolve))
      expect(term.buffer.active.getLine(1)?.isWrapped).toBe(true)
      expect(sessionFooter(term)).toMatchObject({phase:'idle',mode:'bypassPermissions',percent:34})
      const snap=readTerminalInputState(term)
      expect(snap).toMatchObject({
        phase:'idle',emptyPrompt:true,nativeInput:'idle',queuedOnScreen:false,
        suggestionText:'1）按ULAE1占比；2）可以，你来收集；3）更新',
      })
      expect(snap.draftText).toBeUndefined()
    }finally{term.dispose()}
  })

  it('tmux 窄窗格重绘时只读取两条边框以内的建议、草稿和底栏',async()=>{
    const term=new Terminal({allowProposedApi:true,cols:105,rows:10})
    const title='会话', width=85
    const top='─'.repeat(width-7)+' '+title+' ─'
    const hint='核对本月汇总表', model='fable-5-2 · ctx 0%'
    const write=(s:string)=>new Promise<void>(resolve=>term.write(s,resolve))
    try{
      await write('\x1b[?1049h'+[top,'❯ \x1b[2m'+hint+'\x1b[0m','─'.repeat(width),model].join('\r\n'))
      // 右边旧画面的普通字随着 tmux 重绘出现在不同行，不属于 Claude 窗格。
      for(const [border,y] of [[top,2],['─'.repeat(width),2],[top,4],[top,2]] as const){
        await write('\x1b[1;1H'+border)
        await write('\x1b[2;86H\x1b[K\x1b[4;86H\x1b[K'+`\x1b[${y};86H`+'old output\x1b[2;3H')
        expect(readTerminalInputState(term)).toMatchObject({phase:'idle',nativeInput:'idle',suggestionText:hint})
        expect(readTerminalInputState(term).draftText).toBeUndefined()
        expect(sessionFooter(term)).toMatchObject({phase:'idle',model:'claude-fable-5-2'})
      }
      // 在备用屏幕收窄 xterm 后，不可见的列仍留在底层 buffer line。
      term.resize(width,10)
      expect(term.buffer.active.getLine(1)?.translateToString(true)).toContain('old output')
      expect(readTerminalInputState(term)).toMatchObject({phase:'idle',suggestionText:hint})
      expect(sessionFooter(term)?.phase).toBe('idle')
      await write('\x1b[2;3H'+hint+'\x1b[2;15H')
      expect(readTerminalInputState(term)).toMatchObject({phase:'draft',draftText:hint})
      expect(sessionFooter(term)?.phase).toBe('draft')
      await write('\x1b[2;3H\x1b[2m'+hint+'\x1b[0m真输入\x1b[2;3H')
      expect(readTerminalInputState(term)).toMatchObject({phase:'draft',draftText:hint+'真输入'})
      await write('\x1b[5;1HEsc to deny\x1b[2;3H')
      expect(readTerminalInputState(term).phase).toBe('approval')
    }finally{term.dispose()}
  })

  it('仅在确认 extendedKeys=true 时发 CSI-u Ctrl+Enter，否则回落到通用 Ctrl+X Ctrl+S',()=>{
    expect(steerSequenceForHint('ctrl+enter',true)).toBe('\x1b[13;5u')
    expect(steerSequenceForHint('ctrl+enter',false)).toBe('\x18\x13')
    expect(steerSequenceForHint('alt+enter',false)).toBe('\x1b\r')
    expect(steerSequenceForHint('ctrl+s',false)).toBe('\x13')
    expect(steerSequenceForHint('ctrl+x ctrl+s',true)).toBe('\x18\x13')
    expect(steerSequenceForHint(undefined,true)).toBe('\x18\x13')
  })

  it('浅色主题灰阶 RGB / 256 色、段内无样式空格、首字反色光标与底栏隐藏光标均识别为 suggestionText 而非草稿',async()=>{
    const cases=[
      '\x1b[38;2;153;153;153m好的，  等校验完成后继续\x1b[0m',
      '\x1b[38;5;244m好的，\x1b[0m  \x1b[38;5;244m等校验完成后继续\x1b[0m',
      '\x1b[90m好的，  等校验完成后继续\x1b[0m',
      '\x1b[7m好\x1b[27m\x1b[38;2;153;153;153m的，  等校验完成后继续\x1b[0m',
    ]
    for(const styledHint of cases){
      const term=new Terminal({allowProposedApi:true,cols:90,rows:10})
      try{
        // 模拟隐藏硬件光标停靠在底栏第 0 列（非 cols - 1）
        const frame=['──────',`\x1b[39m❯ ${styledHint}`,'──────','⏵⏵ bypass permissions on · ? for shortcuts'].join('\r\n')+'\x1b[4;1H'
        await new Promise<void>(resolve=>term.write(frame,resolve))
        const snap=readTerminalInputState(term)
        expect(snap).toMatchObject({
          phase:'idle',
          emptyPrompt:true,
          suggestionText:'好的，  等校验完成后继续',
        })
        expect(snap.draftText).toBeUndefined()
      }finally{term.dispose()}
    }
  })

  it('从提示框底栏提取 5h / 7d 额度百分比，忽略正文旧文本和重复冲突行',()=>{
    const top='─'.repeat(105)+' test ─', bottom='─'.repeat(112)
    expect(readTerminalQuota(viewport([
      '正文里提到的 5h 99%',
      top,'❯',bottom,
      '  opus-4-7 · ctx 18% · $0.42 · 5h 24% · 7d 56%',
      '  ⏵⏵ bypass permissions on',
    ],2,2,112))).toEqual({fiveHourPct:24,sevenDayPct:56})

    expect(readTerminalQuota(viewport([
      top,'❯',bottom,
      '  5h: 12%  7d: 33%',
    ],1,2,112))).toEqual({fiveHourPct:12,sevenDayPct:33})

    // 重复冲突行被拒绝
    expect(readTerminalQuota(viewport([
      top,'❯',bottom,
      '  opus-4-7 · 5h 10%',
      '  opus-4-7 · 5h 20%',
    ],1,2,112))).toBeUndefined()
  })

  it('终端权威实时状态准确区分忙碌、后台子代理、待审批与已空闲',async()=>{
    const term=new Terminal({allowProposedApi:true,cols:110,rows:14})
    const write=(s:string)=>new Promise<void>(resolve=>term.write(s,resolve))
    const frame=(body:string[],footer:string)=>'\x1b[2J\x1b[H'+[...body,'─'.repeat(110),'❯ ','─'.repeat(110),footer].join('\r\n')
    try{
      await write(frame(['\x1b[38;5;209m✻\x1b[0m Germinating... (14m 57s · ↓ 46.6k tokens)'],'  ⏵⏵ bypass permissions on · esc to interrupt'))
      expect(readTerminalRuntimeState(term)).toMatchObject({
        phase:'busy',
        screenBusy:true,
        backgroundRunning:false,
        statusText:'✻ Germinating... (14m 57s · ↓ 46.6k tokens)',
      })

      await write(frame(['✻ Waiting for 2 background agents to finish',''],'  ⏵⏵ bypass permissions on'))
      expect(readTerminalRuntimeState(term)).toMatchObject({
        phase:'busy',screenBusy:true,backgroundRunning:true,backgroundAgentCount:2,waitingAgentCount:2,
      })
      const wrapped=viewport(['✻ Waiting for 2 background agents to finish','','──────','❯ 第一行','  第二行','──────'],4,8)
      expect(readTerminalInputState(wrapped)).toMatchObject({phase:'busy',emptyPrompt:false,draftText:'第一行\n第二行'})
      expect(readTerminalInputState(wrapped).nativeInput).toBeUndefined()
      expect(readTerminalRuntimeState(wrapped).waitingAgentCount).toBe(2)
      const idle=viewport(['● Waiting for 2 background agents to finish','──────','❯','──────','? for shortcuts'],2)
      expect(readTerminalRuntimeState(idle).waitingAgentCount).toBeUndefined()
      expect(readTerminalInputState(idle).phase).toBe('idle')
      await write(frame(['  2 local agents · ↓ to manage'],'  esc to cancel · 2 running'))
      expect(readTerminalRuntimeState(term)).toMatchObject({
        phase:'busy',
        backgroundRunning:true,
      })

      expect(readTerminalRuntimeState(term).backgroundAgentCount).toBe(2)
      await write(frame(['● 继续处理。'],'  ⏵⏵ bypass permissions on · 3 background agents · 1 shell · ↓ to manage'))
      expect(readTerminalRuntimeState(term)).toMatchObject({backgroundAgentCount:3,backgroundShellCount:1})
      await write(frame(['● We checked 3 agents yesterday.'],'  ? for shortcuts'))
      expect(readTerminalRuntimeState(term).backgroundAgentCount).toBeUndefined()
      expect(readTerminalRuntimeState(term).backgroundRunning).toBe(false)

      await write(frame(['● 全部完成。'],'  ⏵⏵ bypass permissions on · ? for shortcuts'))
      expect(readTerminalRuntimeState(term)).toEqual({
        phase:'idle',
        screenBusy:false,
        backgroundRunning:false,
      })

      await write(frame(['Do you want to proceed?'],'  Esc to deny · Tab to amend'))
      expect(readTerminalRuntimeState(term)).toMatchObject({
        phase:'approval',
        screenBusy:false,
      })
    }finally{term.dispose()}
  })

  it('主回复 done 后继续识别子智能体和通用任务，后台工作不阻塞输入',()=>{
    const frame=(body:string[],footer='⏵⏵ bypass permissions on')=>viewport([...body,...prompt,footer],body.length+1)
    const done='✻ Crunched for 1m 27s · done 10:34 PM'
    const agents=frame([done+' · 2 local agents still running','','  ◈ max · /effort'])
    expect(readTerminalInputState(agents).phase).toBe('idle')
    expect(readTerminalRuntimeState(agents)).toMatchObject({phase:'busy',screenBusy:false,backgroundRunning:true,backgroundAgentCount:2})
    expect(readTerminalRuntimeState(frame([done+' · 1 task still running']))).toMatchObject({
      phase:'busy',screenBusy:false,backgroundRunning:true,backgroundTaskCount:1,
    })
    expect(readTerminalRuntimeState(frame([done], '  esc to cancel · 2 running'))).toMatchObject({backgroundRunning:true,backgroundTaskCount:2})
    expect(readTerminalRuntimeState(frame([done],'  ⏵⏵ bypass permissions on · ctrl+x ctrl+k twice to stop background agents'))).toMatchObject({backgroundRunning:true})
    expect(readTerminalRuntimeState(frame([done+' · 1 agent still running','● 后续回复',done]))).toEqual({phase:'idle',screenBusy:false,backgroundRunning:false})
    expect(readTerminalRuntimeState(frame(['● 2 tasks still running','● 2 agents still running']))).toEqual({phase:'idle',screenBusy:false,backgroundRunning:false})
    expect(readTerminalRuntimeState(frame([done],'  ⏵⏵ bypass permissions on · 0 tasks'))).toEqual({phase:'idle',screenBusy:false,backgroundRunning:false})
  })

  it('终端底栏换行或重绘中仅有原生任务管理提示时，仍显示后台状态',()=>{
    const wrap=viewport([...prompt,'  ⏵⏵ bypass permissions on · 2 local','  agents · 1 shell · ↓ to manage'],1)
    expect(readTerminalRuntimeState(wrap)).toMatchObject({backgroundAgentCount:2,backgroundShellCount:1})
    const redrawing=viewport(['● 回复已完成。','  2 local agents · ↓ to manage','[ttmux-cla0:sudo*'],1)
    expect(readTerminalRuntimeState(redrawing)).toMatchObject({backgroundRunning:true,backgroundAgentCount:2})
    const clean=viewport(['● 2 local agents · ↓ to manage','[ttmux-cla0:sudo*  2 agents'],1)
    expect(readTerminalRuntimeState(clean).backgroundRunning).toBe(false)
  })

  it('后台 shell 详情浮层不被误判为 AskUserQuestion 菜单，且未点开时识别 1 shell still running',async()=>{
    const term=new Terminal({allowProposedApi:true,cols:110,rows:18})
    const write=(s:string)=>new Promise<void>(resolve=>term.write(s,resolve))
    try{
      // 场景 1：点开后台 shell 详情浮层
      const overlayLines=[
        '● 两条记忆都已更新。现在等回归测试跑完。',
        '* Crunched for 46m 40s · done 1:12 PM · 1 shell still running',
        '─'.repeat(110),
        'Run full regression suite',
        'shell',
        '',
        'Status:   running',
        'Runtime:  2m 37s',
        'Command:  pytest tests/regression',
        '',
        'Output',
        'No output yet',
        '',
        '← to go back · x to stop · Enter/Space to close · Esc to close',
      ]
      await write('\x1b[2J\x1b[H'+overlayLines.join('\r\n'))
      const inp=readTerminalInputState(term)
      expect(inp.phase).not.toBe('menu')
      expect(inp.backgroundOverlay).toMatchObject({
        kind:'shell',
        running:true,
        title:'Run full regression suite',
        runtime:'2m 37s',
      })
      expect(readTerminalRuntimeState(term)).toMatchObject({
        phase:'busy',
        backgroundRunning:true,
        backgroundShellCount:1,
        backgroundShellLabel:'Run full regression suite',
      })
      expect(readTerminalPrompt(term)).toBeUndefined()

      // 场景 2：未点开浮层，仅在提示框上方显示 1 shell still running
      const normalFrame='\x1b[2J\x1b[H'+[
        '● 两条记忆都已更新。现在等回归测试跑完。',
        '* Crunched for 46m 40s · done 1:12 PM · 1 shell still running',
        '─'.repeat(110),
        '❯ ',
        '─'.repeat(110),
        '  ⏵⏵ bypass permissions on · ? for shortcuts',
      ].join('\r\n')
      await write(normalFrame)
      expect(readTerminalRuntimeState(term)).toMatchObject({
        phase:'busy',
        backgroundRunning:true,
        backgroundShellCount:1,
      })

      // 场景 3：输入 /us 弹出斜杠补全列表时，标记 slashCompletionOpen=true
      const slashFrame='\x1b[2J\x1b[H'+[
        '─'.repeat(110),
        '❯ /us',
        '─'.repeat(110),
        '  ❯ /usage   Show plan usage limits',
        '    /user    Manage user config',
      ].join('\r\n')
      await write(slashFrame)
      expect(readTerminalInputState(term)).toMatchObject({
        draftText:'/us',
        slashCompletionOpen:true,
      })

      // 场景 4：1% until auto-compact 挡在提示框上方 + 底栏 `· 1 shell · ↓ to manage`
      const liveShellFrame='\x1b[2J\x1b[H'+[
        '● 回归测试正在后台运行。',
        '✻ Sautéed for 2m 34s · done 3:01 PM · 1 shell still running',
        '                                                                                1% until auto-compact',
        '─'.repeat(110),
        '\x1b[39m❯ \x1b[2m好的，等测试完成后继续\x1b[0m',
        '─'.repeat(110),
        '  opus-5-5 · ctx 96% · $92.85 · 5h 19%',
        '  ⏵⏵ bypass permissions on · 1 shell · ↓ to manage',
      ].join('\r\n')+'\x1b[5;3H'
      await write(liveShellFrame)
      expect(readTerminalRuntimeState(term)).toMatchObject({
        phase:'busy',
        screenBusy:false,
        backgroundRunning:true,
        backgroundShellCount:1,
      })

      // 场景 5：仅底栏出现 `· 2 shells · ↓ to manage`（正文已滚出或无 still running）也准确识别
      const footerOnlyShell='\x1b[2J\x1b[H'+[
        '● 后台任务已启动。',
        '─'.repeat(110),
        '❯ ',
        '─'.repeat(110),
        '  opus-5-5 · ctx 40%',
        '  ⏵⏵ bypass permissions on · 2 shells · ↓ to manage',
      ].join('\r\n')+'\x1b[3;3H'
      await write(footerOnlyShell)
      expect(readTerminalRuntimeState(term)).toMatchObject({
        phase:'busy',
        backgroundRunning:true,
        backgroundShellCount:2,
      })

      // 场景 6：仅提示框上方有 1% until auto-compact + 1 shell still running（无底栏 shell 提示）也能穿透识别
      const autoCompactAboveShell='\x1b[2J\x1b[H'+[
        '✻ Sautéed for 2m 34s · done 3:01 PM · 1 shell still running',
        '                                                                                1% until auto-compact',
        '─'.repeat(110),
        '❯ ',
        '─'.repeat(110),
        '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
      ].join('\r\n')+'\x1b[4;3H'
      await write(autoCompactAboveShell)
      expect(readTerminalRuntimeState(term)).toMatchObject({
        phase:'busy',
        backgroundRunning:true,
        backgroundShellCount:1,
      })

      // 场景 7：后续轮次已干净结束时，不向上穿透误读旧轮次的 1 shell still running，也不误读 tmux 底部状态栏
      const settledAfterOldShell='\x1b[2J\x1b[H'+[
        '✻ Sautéed for 2m 34s · done 3:01 PM · 1 shell still running',
        '● 回归全部通过。',
        '✻ Crunched for 8s · done 3:06 PM',
        '                                                                                1% until auto-compact',
        '─'.repeat(110),
        '❯ ',
        '─'.repeat(110),
        '  opus-5-5 · ctx 97%',
        '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
        '[ttmux-cla0:bash*                                                    "1 shell demo" 23:06 08-12月-26',
      ].join('\r\n')+'\x1b[6;3H'
      await write(settledAfterOldShell)
      expect(readTerminalRuntimeState(term)).toEqual({
        phase:'idle',
        screenBusy:false,
        backgroundRunning:false,
      })
    }finally{term.dispose()}
  })
})
