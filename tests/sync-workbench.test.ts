import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {PreviewSheet,RecordSheet} from '../src/renderer/components/SyncWorkbenchRecords'
import {OptionalDirectoryBinding} from '../src/renderer/components/DirectoryPairFields'
import {describe,expect,it} from 'vitest'
import {activate,blank,hasSessionConversation,loadSaved,mergeLegacy,normalizedDirectoryPair,pairKey,plannedBytes,previewGate,sessionPreviewLine,sessionSubtitle} from '../src/renderer/components/SyncWorkbenchData'
import type {Preview,RemoteSessionCandidate} from '../src/renderer/components/SyncWorkbenchData'

const plan:Preview={token:'本次预览',bootstrap:false,blockedReason:null,needsOverwrite:['双方改动的文件'],changes:[
  {kind:'Delete',path:'目录',isDir:true,sourceBytes:0},{kind:'Modify',path:'双方改动的文件',sourceBytes:3200}
]}

describe('工作台预览确认',()=>{
  it('即使已勾选两种确认也不能执行空来源或旧引擎的计划',()=>{
    expect(previewGate({...plan,blockedReason:'来源目录为空'},true,true).canExecute).toBe(false)
    const old=JSON.parse(JSON.stringify(plan))
    delete old.needsOverwrite
    expect(previewGate(old,true,true).canExecute).toBe(false)
    delete old.blockedReason
    expect(previewGate(old,true,true).canExecute).toBe(false)
  })
  it('逐项区分删除、冲突和无风险的计划',()=>{
    expect(previewGate(plan,false,true).canExecute).toBe(false)
    expect(previewGate(plan,true,false).canExecute).toBe(false)
    expect(previewGate(plan,true,true).canExecute).toBe(true)
    expect(previewGate({...plan,changes:[],needsOverwrite:[]},false,false).canExecute).toBe(true)
    expect(previewGate({...plan,changes:[],needsOverwrite:[],skippedSymlinks:['ffmpeg_bin']},false,false).canExecute).toBe(true)
    expect(plannedBytes([...plan.changes,{kind:'Delete',path:'删除文件',sourceBytes:88}])).toBe(3200)
  })
})

describe('工作区别名与旧数据',()=>{
  const a={host:'host',session:'会话',local:'D:\\甲',remote:'/a',name:'甲',id:'a'}
  const b={...a,local:'D:\\乙',remote:'/b',name:'乙',id:'b'}
  const old={host:a.host,workspaces:[a,b],activeWorkspaceId:b.id,history:[{host:a.host,at:'旧时间',message:'旧记录'}]}
  it('恢复当前旧工作区及独立目录，同时更新既有会话目录读口',()=>{
    const s=mergeLegacy(loadSaved(),old,false)
    expect(s.activeWorkspaceId).toBe(b.id)
    expect(s.pairs[pairKey(a.host,a.session)].remote).toBe(b.remote)
    const switched=activate(s,a,a.id)
    expect(switched.pairs[pairKey(a.host,a.session)].remote).toBe(a.remote)
    expect(switched.workspaces[1].remote).toBe(b.remote)
  })
  it('旧客户端已导入时只补名称，不重放历史或覆盖后来选择',()=>{
    const initial=loadSaved()
    const s=activate({...initial,history:old.history},{host:'另一台',session:'另一个会话',...blank})
    const migrated=mergeLegacy(mergeLegacy(s,old,true),old,true)
    expect(migrated.workspaces).toHaveLength(2)
    expect(migrated.host).toBe('另一台')
    expect(migrated.history).toEqual(old.history)
  })
})

describe('远端会话对话过滤与副标题展示',()=>{
  const base:RemoteSessionCandidate={id:'44444444-4444-4444-8444-444444444444',displayName:'未命名会话（2026-12-03 18:00）',titleText:'未命名会话',workingDirectory:'/opt/claude-code/workspace'}
  it('优先依据 hasConversation 过滤，并兼容无该字段的旧响应',()=>{
    expect(hasSessionConversation({...base,hasConversation:true})).toBe(true)
    expect(hasSessionConversation({...base,hasConversation:false,summary:'误标摘要'})).toBe(false)
    expect(hasSessionConversation({...base,hasTranscript:false,excerpt:'残留'})).toBe(false)
    expect(hasSessionConversation({...base,hasTranscript:true})).toBe(false)
    expect(hasSessionConversation({...base,hasTranscript:true,excerpt:'排查超时问题'})).toBe(true)
  })
  it('副标题优先展示摘要或单行对话摘录并附带工作目录',()=>{
    expect(sessionPreviewLine({...base,excerpt:'第一句提问\nClaude: 回复内容'})).toBe('第一句提问 · Claude: 回复内容')
    expect(sessionSubtitle({...base,summary:'登录超时排查',excerpt:'第一句提问'})).toBe('登录超时排查 · /opt/claude-code/workspace')
    expect(sessionSubtitle({...base,excerpt:'第一句提问\nClaude: 回复内容'})).toBe('第一句提问 · Claude: 回复内容 · /opt/claude-code/workspace')
    expect(sessionSubtitle(base)).toBe('/opt/claude-code/workspace')
    expect(sessionSubtitle({...base,workingDirectory:''})).toBe(base.id)
  })
})


describe('会话内手动同步',()=>{
  const pair={host:'host',session:'session-a',local:'D:\\本机\\项目 A',remote:'/远端/资料 B'}

  it('保留未放行文件的父目录及受保护空目录，只列出本次确实要删除的路径',()=>{
    const review:Preview={...plan,needsOverwrite:[],sensitive:['项目/.env','项目/a.pem'],
      protectedDirectoryDeletes:{项目:['项目/.env','项目/a.pem'],空目录:['空目录']},
      changes:['项目','项目/.env','项目/a.pem','空目录'].map(path=>({path,kind:'Delete',sourceBytes:0,isDir:!path.includes('/')}))}
    expect(previewGate(review,false,false)).toMatchObject({changes:[],deletes:0,canExecute:true})
    expect(previewGate(review,false,false,['项目/.env','空目录'])).toMatchObject({deletes:1,canExecute:false})
    expect(previewGate(review,true,false,review.sensitive).changes.map(c=>c.path)).toEqual(['项目','项目/.env','项目/a.pem'])
  })
  it('默认跳过敏感文件，放行后仍要求对应的删除和覆盖确认',()=>{
    const sensitive=['.env','证书.pem']
    const review:Preview={...plan,sensitive,needsOverwrite:['.env'],changes:[
      {kind:'Modify',path:'.env',sourceBytes:20},{kind:'Delete',path:'证书.pem',sourceBytes:0}
    ]}
    expect(previewGate(review,false,false)).toMatchObject({deletes:0,conflicts:[],canExecute:true})
    expect(previewGate(review,true,false,['.env'])).toMatchObject({conflicts:['.env'],canExecute:false})
    expect(previewGate(review,false,true,['证书.pem'])).toMatchObject({deletes:1,canExecute:false})
    expect(previewGate(review,true,true,sensitive).canExecute).toBe(true)
    const html=renderToStaticMarkup(createElement(PreviewSheet,{inline:true,plan:review,direction:'upload',
      pair,close:()=>{},execute:()=>{}}))
    expect(html).toContain('默认跳过')
    expect(html.match(/type="checkbox"/g)).toHaveLength(2)
    expect(html).not.toContain('checked=')
    expect(html).not.toContain('<dialog')
  })

  it.each(['upload','download'] as const)('保留 %s 的中文路径、组合字符和事件文字',direction=>{
    const path='报告/核对 e\u0301 📁.txt'
    const changes=[{kind:'Modify',path,sourceBytes:101}]
    const preview=renderToStaticMarkup(createElement(PreviewSheet,{inline:true,direction,pair,
      plan:{...plan,changes,needsOverwrite:[path]},close:()=>{},execute:()=>{}}))
    const message='已校验 变更 📁'
    const receipt=renderToStaticMarkup(createElement(RecordSheet,{inline:true,
      row:{...pair,at:'2026-01-01T00:00:00Z',direction,message,result:'成功'},
      detail:{changes,conflicts:[path],events:[{at:'2026-01-01T00:00:00Z',text:message}]},close:()=>{}}))
    for(const view of [preview,receipt]){
      for(const literal of [path,pair.local,pair.remote])expect(view).toContain(literal)
      expect(view).not.toContain('�')
    }
    expect(receipt).toContain(message)
    expect(preview).toContain('disabled')
  })

  it('新建会话默认可不绑定，启用后保留盘符和 UNC 路径',()=>{
    const render=(value:typeof pair|null)=>renderToStaticMarkup(createElement(OptionalDirectoryBinding,{
      host:pair.host,pair:value,disabled:false,setPair:()=>{}
    }))
    expect(render(null)).toContain('role="switch"')
    expect(render(null)).not.toContain('浏览远端')
    expect(render(pair)).toContain(pair.local)
    const unc=String.raw`\\server\share\项目`
    expect(normalizedDirectoryPair({local:' '+unc+' ',remote:' /远端 '})).toEqual({local:unc,remote:'/远端'})
    expect(()=>normalizedDirectoryPair({local:'D:项目',remote:'/远端'})).toThrow()
    expect(()=>normalizedDirectoryPair({local:pair.local,remote:'/远端/../其它'})).toThrow()
  })
})
