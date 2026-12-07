import {describe,expect,it,vi} from 'vitest'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import ChatMarkdown from '../src/renderer/components/ChatMarkdown'
import {deliveryMessage,deliveryReference,extractBashWorkspaceRefs,findDelivery,locateDelivery,mentionedProjectFromMountPath,projectQueryPath} from '../src/renderer/components/fileReference'
import {remoteFileError} from '../src/renderer/utils/implicitPath'

const mount='/opt/claude-code/workspace'
const root=mount+'/claude/regular_financial_analysis'
const project='/workspace/claude/regular_financial_analysis'
const dir='reports&notes/202610_sample/04_slides'
const cwd=project+'/'+dir
const file='project_v30/pages/第 05 页.png'

describe('对话交付物按完整路径定位',()=>{
  it('项目根、祖先工作目录、嵌套目录和容器绝对路径指向同一文件',()=>{
    for(const [raw,base] of [[file,cwd],[dir+'/'+file,root],['./regular_financial_analysis/'+dir+'/'+file,'/workspace/claude'],[cwd+'/'+file,root],[root+'/'+dir+'/'+file,cwd]])
      expect(deliveryReference(raw,base,root)).toEqual({path:dir+'/'+file})
  })
  it('保留所在版本目录和源码行号',()=>{
    expect(deliveryReference('../project_v12/pages/说明.md:7:2',cwd+'/project_v30',root)).toEqual({path:dir+'/project_v12/pages/说明.md',line:7})
    expect(deliveryReference('pages/说明.md',cwd+'/project_v30',root)?.path).toBe(dir+'/project_v30/pages/说明.md')
  })
  it('拒绝越界、网络链接、本地盘符和非受管目录，缺失 cwd 才使用绑定根',()=>{
    for(const raw of ['../../../../outside.png','/workspace/other/说明.md','/workspace/claude/../etc/passwd','/workspace/claude/project_sibling/../../etc/passwd','file:///a.txt','C:\\a.txt','//other/test.md','~/test.md'])
      expect(deliveryReference(raw,cwd,root)).toBeNull()
    expect(deliveryReference('/workspace/claude/project_sibling/README.md','/workspace/project','/opt/claude-code/workspace/project')).toBeNull()
    expect(deliveryReference('说明.md','/workspace/other',root)).toBeNull()
    expect(deliveryReference('说明.md','',root)).toEqual({path:'说明.md'})
  })
  it('完整识别中文、&、无尾斜线的目录、编码链接，跳过围栏代码和网址',()=>{
    const value=['目录：'+dir+'/project_v30/pages，或 `project_v12/pages`。','[中文文件](project_v30/pages/%E7%AC%AC%2005%20%E9%A1%B5.png)','```sh','cat example.txt','```','https://example.com/doc.pdf'].join('\n\n')
    const prepared=deliveryMessage(value,root,root)
    expect(prepared.refs).toEqual([{path:dir+'/project_v30/pages'},{path:'project_v12/pages'},{path:file}])
    expect(prepared.markdown).toContain('['+dir+'/project_v30/pages]')
  })
  it('改绑后使用新的根重新解释历史记录，受管兄弟项目显式标记 root，非受管根拒绝原项目绝对引用',()=>{
    const nextRoot=mount+'/claude/另一个项目'
    const unmanagedRoot=mount+'/工作/另一个项目'
    const reply='[旧交付物]('+cwd+'/project_v30/pages/01.png)'
    expect(deliveryMessage(reply,cwd,root).refs[0].path).toBe(dir+'/project_v30/pages/01.png')
    expect(deliveryMessage(reply,cwd,nextRoot).refs[0]).toMatchObject({root,path:dir+'/project_v30/pages/01.png'})
    expect(deliveryMessage(reply,cwd,unmanagedRoot).refs).toEqual([])
  })
  it('链接标题不影响取址，中文根目录和空格文件名只编码一次',()=>{
    const base=mount+'/工作/月报项目'
    const result=deliveryMessage('[同名说明](<./月报项目/第 5 页.md>)','/workspace/工作',base)
    expect(result.cwd).toBe(base)
    expect(result.refs).toEqual([{path:'第 5 页.md'}])
    expect(result.markdown).toBe('[同名说明](./'+encodeURIComponent('第 5 页.md')+')')
  })
  it('同一行的字号和像素值是正文，真实路径与显式的同名文件链接可以点击',()=>{
    const result=deliveryMessage('Sonnet 5.5，字号 7.5pt，行距 12.5px，缩进 `0.75em`。见 output/说明.md 和 [显式文件](7.5pt)。',root,root)
    expect(result.refs.map(ref=>ref.path)).toEqual(['output/说明.md','7.5pt'])
    const html=renderToStaticMarkup(createElement(ChatMarkdown,{value:result.markdown,ctx:{root,cwd:result.cwd,open:()=>{}}}))
    expect(html.match(/class="chat-path chat-path-inline"/g)).toHaveLength(2)
    expect(html).toContain('title="output/说明.md"')
    expect(html).toContain('<span>说明.md</span></button>')
    expect(html).toContain('file-type-icon')
    expect(html).toContain('<span>显式文件</span></button>')
  })
  it('原回复的 cwd 已以 04_slides 结尾，精确路径优先，只有一个已验证候选才纠正',async()=>{
    const [ref]=deliveryMessage('正文 7.5pt，见 `04_slides/审阅/`。',cwd,root).refs
    const exact=dir+'/04_slides/审阅',corrected=dir+'/审阅',projectRelative='04_slides/审阅'
    expect(ref).toEqual({path:exact,alternatives:[corrected,projectRelative],spelling:'04_slides/审阅/'})
    const attempts:string[]=[]
    const inspect=(existing:string[])=>async(path:string)=>{
      attempts.push(path)
      if(!existing.includes(path))throw Error('[Errno 2] No such file or directory')
      return {kind:'dir'}
    }
    expect((await locateDelivery(ref,inspect([exact,corrected,projectRelative]))).path).toBe(exact)
    expect(attempts).toEqual([exact])
    attempts.length=0
    expect((await locateDelivery(ref,inspect([corrected]))).path).toBe(corrected)
    expect(attempts).toEqual([exact,corrected,projectRelative])
    await expect(locateDelivery(ref,inspect([corrected,projectRelative]))).rejects.toThrow('多个匹配路径')
    await expect(locateDelivery(ref,inspect([]))).rejects.toThrow('Errno 2')
    attempts.length=0
    await expect(locateDelivery(ref,async path=>{attempts.push(path);throw Error('Permission denied')})).rejects.toThrow('Permission denied')
    expect(attempts).toEqual([exact])
  })
  it('绝对路径和仅有文件名的引用均不按同名纠正',()=>{
    const refs=deliveryMessage('[精确]('+cwd+'/04_slides/审阅/) 和 `同名.png`',cwd,root).refs
    expect(refs.every(ref=>!ref.alternatives)).toBe(true)
  })
})

describe('云南交付目录的按需定位',()=>{
  const root='/opt/claude-code/workspace/claude/Yunan_Trip_Plan'
  const cwd='/workspace/claude/Yunan_Trip_Plan/handoff'
  const missing=Error('TTMUX_PATH_MISSING')
  const markdown='报告 `claude/Yunan_Trip_Plan/handoff/report.json`，行程 “Yunan Trip v3.html”。'
  it('倍率、尺寸和版本保持原文，明确的路径和链接仍可点击',()=>{
    const text='倍率 1.5x、`2.0x`、1.5倍，字号 7.5pt，尺寸 12.5px×7.5px，版本 v1.0.5-beta.1、`1.0.5`。'
    const prepared=deliveryMessage(text+' 路径 `./1.5x` 和 [同名文件](1.5x)。',cwd,root)
    expect(prepared.markdown).toContain(text)
    expect(prepared.refs.map(ref=>ref.path)).toEqual(['handoff/1.5x'])
    const html=renderToStaticMarkup(createElement(ChatMarkdown,{value:prepared.markdown,ctx:{root,cwd:prepared.cwd,open:()=>{}}}))
    expect(html.match(/class="chat-path chat-path-inline"/g)).toHaveLength(2)
  })
  it('挂载总目录退化时，两入口保留完整引用与同一个项目查询范围',()=>{
    const label='claude/Yunan_Trip_Plan/handoff/report.json'
    const prepared=deliveryMessage('`'+label+'` 和 `report.json`',cwd,mount)
    expect(prepared.refs).toEqual([{path:label,spelling:label}])
    expect(projectQueryPath(mount,label,'report.json')).toBe('claude/Yunan_Trip_Plan/report.json')
    expect(projectQueryPath('/workspace/claude','Yunan_Trip_Plan/handoff/report.json','report.json')).toBe('Yunan_Trip_Plan/report.json')
    expect(projectQueryPath(root,'handoff/report.json','report.json')).toBe('report.json')
    expect(remoteFileError(Error("Error invoking remote method 'remote:files': Error: TTMUX_PATH_MISSING"))).toBe('文件不存在')
    expect(remoteFileError(Error("Error invoking remote method 'remote:files': Error: 查询范围超出当前项目"))).toBe('查询范围超出当前项目')
  })
  it('正文文件仅显示文件名与图标（tooltip 保留完整路径），并按唯一结果打开',async()=>{
    const prepared=deliveryMessage(markdown,cwd,root)
    const html=renderToStaticMarkup(createElement(ChatMarkdown,{value:prepared.markdown,ctx:{root,cwd:prepared.cwd,open:()=>{}}}))
    expect(html).toContain('title="claude/Yunan_Trip_Plan/handoff/report.json"')
    expect(html).toContain('<span>report.json</span></button>')
    expect(html).toContain('<span>Yunan Trip v3.html</span></button>')
    const actual=['handoff/shots/report.json','Yunan Trip v3.html']
    const requested:string[]=[]
    const inspect=async(path:string)=>{
      requested.push(path)
      if(!actual.includes(path))throw missing
      return {kind:'file'}
    }
    const find=async(name:string)=>({complete:true,matches:actual.filter(path=>path.split('/').at(-1)===name)})
    for(const [index,ref] of prepared.refs.entries())
      await expect(findDelivery(ref,inspect,find)).resolves.toMatchObject({path:actual[index]})
    expect(requested).toContain('handoff/Yunan Trip v3.html')
    expect(deliveryReference('/workspace/claude/Other/report.json',cwd,root)).toEqual({
      root:'/opt/claude-code/workspace/claude/Other',path:'report.json',
    })
    expect(deliveryReference('claude/Other/report.json',cwd,root)).toEqual({
      root:'/opt/claude-code/workspace/claude/Other',path:'report.json',
    })
    expect(deliveryReference('/workspace/other/report.json',cwd,root)).toBeNull()
    expect(prepared.refs[0].path).toBe('handoff/report.json')
  })
  it('区分精确命中、重名、未搜全、真正缺失和项目读取失败',async()=>{
    const ref={path:'handoff/report.json'}
    const inspect=vi.fn(async()=>{throw missing})
    const search=vi.fn(async()=>({complete:true,matches:['handoff/shots/report.json','archive/report.json']}))
    await expect(findDelivery(ref,inspect,search)).resolves.toEqual({choices:['handoff/shots/report.json','archive/report.json'],complete:true})
    expect(inspect).toHaveBeenCalledExactlyOnceWith(ref.path)
    await expect(findDelivery(ref,inspect,async()=>({complete:false,matches:['archive/report.json']}))).resolves.toEqual({choices:['archive/report.json'],complete:false})
    await expect(findDelivery(ref,inspect,async()=>({complete:false,matches:[]}))).rejects.toThrow('项目查询未完成')
    await expect(findDelivery(ref,inspect,async()=>({complete:true,matches:[]}))).rejects.toThrow('TTMUX_PATH_MISSING')
    search.mockClear()
    await expect(findDelivery(ref,async()=>{throw Error('远端路径检查失败：[Errno 2] No such file or directory')},search)).rejects.toThrow('远端路径检查失败')
    await expect(findDelivery(ref,async()=>({kind:'file'}),search)).resolves.toMatchObject({path:ref.path})
    expect(search).not.toHaveBeenCalled()
  })
})

describe('受管工作区跨项目只读引用与同消息相对路径回退',()=>{
  const sessionRoot='/opt/claude-code/workspace/claude/project_alpha&notes'
  const sessionCwd='/workspace/claude/project_alpha&notes'
  const siblingRoot='/opt/claude-code/workspace/claude/project_sibling'
  const missing=Error('TTMUX_PATH_MISSING')

  it('兄弟项目绝对路径渲染为蓝色可点击按钮，同消息相对路径优先本项并在缺失时回退至兄弟项目',async()=>{
    const reply='有一处我没有收尾：`/workspace/claude/project_sibling/README.md` 和一键重建脚本 `model/tools/rebuild.sh` 目前指向 v14。'
    const prepared=deliveryMessage(reply,sessionCwd,sessionRoot)
    expect(prepared.refs).toEqual([
      {root:siblingRoot,path:'README.md',spelling:'/workspace/claude/project_sibling/README.md'},
      {path:'model/tools/rebuild.sh',siblingCandidates:[{root:siblingRoot,path:'model/tools/rebuild.sh'}]},
    ])
    const html=renderToStaticMarkup(createElement(ChatMarkdown,{value:prepared.markdown,ctx:{root:sessionRoot,cwd:prepared.cwd,open:()=>{}}}))
    expect(html.match(/class="chat-path chat-path-inline"/g)).toHaveLength(2)
    expect(html).toContain('title="/workspace/claude/project_sibling/README.md"')
    expect(html).toContain('<span>README.md</span></button>')
    expect(html).toContain('title="model/tools/rebuild.sh"')
    expect(html).toContain('<span>rebuild.sh</span></button>')

    const inspectCalls:Array<[string,string|undefined]>=[]
    const inspect=async(path:string,targetRoot?:string)=>{
      inspectCalls.push([path,targetRoot])
      if(targetRoot===siblingRoot && (path==='README.md'||path==='model/tools/rebuild.sh'))return {kind:'file'}
      throw missing
    }
    const find=vi.fn(async()=>({complete:true,matches:[] as string[]}))
    await expect(findDelivery(prepared.refs[0],inspect,find)).resolves.toEqual({
      root:siblingRoot,path:'README.md',info:{kind:'file'},
    })
    await expect(findDelivery(prepared.refs[1],inspect,find)).resolves.toEqual({
      root:siblingRoot,path:'model/tools/rebuild.sh',info:{kind:'file'},
    })
    expect(inspectCalls).toEqual([
      ['README.md',siblingRoot],
      ['model/tools/rebuild.sh',undefined],
      ['model/tools/rebuild.sh',siblingRoot],
    ])
    expect(find).not.toHaveBeenCalled()

    // 当前项目确实存在同名相对路径时，始终优先打开当前项目文件
    const localHits:Array<[string,string|undefined]>=[]
    await expect(findDelivery(prepared.refs[1],async(path,targetRoot)=>{
      localHits.push([path,targetRoot])
      if(!targetRoot && path==='model/tools/rebuild.sh')return {kind:'file'}
      throw missing
    },find)).resolves.toEqual({path:'model/tools/rebuild.sh',info:{kind:'file'}})
    expect(localHits).toEqual([['model/tools/rebuild.sh',undefined]])
  })

  it('裸文本跨项目路径可点击，且同消息短文件名可回退到提及的兄弟项目内搜索',async()=>{
    const reply='参考 /workspace/claude/project_sibling/README.md 与 `rebuild.sh`。'
    const prepared=deliveryMessage(reply,sessionCwd,sessionRoot)
    const html=renderToStaticMarkup(createElement(ChatMarkdown,{value:prepared.markdown,ctx:{root:sessionRoot,cwd:prepared.cwd,open:()=>{}}}))
    expect(html.match(/class="chat-path chat-path-inline"/g)).toHaveLength(2)
    const shortRef=prepared.refs.find(r=>r.path==='rebuild.sh')!
    const inspect=async(path:string,targetRoot?:string)=>{
      if(targetRoot===siblingRoot && path==='model/tools/rebuild.sh')return {kind:'file'}
      throw missing
    }
    const find=async(name:string,targetRoot?:string)=>{
      if(targetRoot===siblingRoot && name==='rebuild.sh')return {complete:true,matches:['model/tools/rebuild.sh']}
      return {complete:true,matches:[]}
    }
    await expect(findDelivery(shortRef,inspect,find)).resolves.toEqual({
      root:siblingRoot,path:'model/tools/rebuild.sh',info:{kind:'file'},
    })
  })

  it('含 & 与中文的兄弟项目路径在实时预览直渲和深层子目录会话中均显示为蓝色可点路径',()=>{
    const raw='目前的中间产物：/workspace/claude/sp&c遗留问题探索/投资需求补充清单_样表_v1.xlsx（尚未经校验，先不要外发）'
    const deepRoot='/opt/claude-code/workspace/claude/budget_2027/财险公司预算'
    const deepCwd='/workspace/claude/budget_2027/财险公司预算'
    // 1. 经 deliveryMessage + ChatMarkdown
    const prepared=deliveryMessage(raw,deepCwd,deepRoot)
    expect(prepared.refs).toEqual([{
      root:'/opt/claude-code/workspace/claude/sp&c遗留问题探索',
      path:'投资需求补充清单_样表_v1.xlsx',
      spelling:'/workspace/claude/sp&c遗留问题探索/投资需求补充清单_样表_v1.xlsx',
    }])
    const html=renderToStaticMarkup(createElement(ChatMarkdown,{value:prepared.markdown,ctx:{root:deepRoot,cwd:prepared.cwd,open:()=>{}}}))
    expect(html).toContain('class="chat-path chat-path-inline"')
    expect(html).toContain('<span>投资需求补充清单_样表_v1.xlsx</span></button>')
    // 2. 实时预览跳过 deliveryMessage 直接走 ChatMarkdown.linkedText + referencePattern
    const liveHtml=renderToStaticMarkup(createElement(ChatMarkdown,{value:raw,ctx:{root:deepRoot,cwd:deepCwd,open:()=>{}}}))
    expect(liveHtml).toContain('class="chat-path chat-path-inline"')
    expect(liveHtml).toContain('title="/workspace/claude/sp&amp;c遗留问题探索/投资需求补充清单_样表_v1.xlsx"')
    expect(liveHtml).toContain('<span>投资需求补充清单_样表_v1.xlsx</span></button>')
  })

  it('挂载根会话中同消息提及完整项目路径与子目录时，裸文件名（如 .py）自动关联该项目的子目录候选并可直查打开',async()=>{
    const mountRoot='/opt/claude-code/workspace'
    const mountCwd='/workspace'
    const msg='报告存为 `/workspace/claude/demo_proj/01_out/report.md`。两个脚本 `sim_a.py` 和 `sim_b.py` 放在 `02_work/calc/`。'
    const prepared=deliveryMessage(msg,mountCwd,mountRoot)
    const simA=prepared.refs.find(r=>r.path==='sim_a.py')!
    const dirRef=prepared.refs.find(r=>r.path==='02_work/calc')!
    expect(simA).toBeDefined()
    expect(simA.alternatives).toContain('02_work/calc/sim_a.py')
    expect(simA.siblingCandidates).toContainEqual({
      root:'/opt/claude-code/workspace/claude/demo_proj',
      path:'02_work/calc/sim_a.py',
    })
    expect(dirRef.siblingCandidates).toContainEqual({
      root:'/opt/claude-code/workspace/claude/demo_proj',
      path:'02_work/calc',
    })
    const inspect=async(path:string,targetRoot?:string)=>{
      if(targetRoot==='/opt/claude-code/workspace/claude/demo_proj' && path==='02_work/calc/sim_a.py')return {kind:'file'}
      throw missing
    }
    const find=vi.fn(async()=>({complete:true,matches:[] as string[]}))
    await expect(findDelivery(simA,inspect,find)).resolves.toEqual({
      root:'/opt/claude-code/workspace/claude/demo_proj',
      path:'02_work/calc/sim_a.py',
      info:{kind:'file'},
    })
    expect(find).not.toHaveBeenCalled()
  })

  it('中文紧邻路径、带空格引号文档、目录图标及同轮工具编辑的裸文件名均能正确识别与渲染',()=>{
    const mountRoot='/opt/claude-code/workspace'
    const mountCwd='/workspace'
    const turnToolRefs=[
      {path:'claude/demo_proj/02_work/calc/sim_a.py'},
      {path:'claude/demo_proj/01_out/summary_2026.md'},
    ]
    const msg='完整意见存为/workspace/claude/demo_proj/01_out/summary_2026.md，同步更新了sim_a.py，另附“季度 汇总 2026.md”与目录 `02_work/calc/`。'
    const prepared=deliveryMessage(msg,mountCwd,mountRoot,turnToolRefs)
    expect(prepared.refs.some(r=>r.path==='claude/demo_proj/01_out/summary_2026.md')).toBe(true)
    const sim=prepared.refs.find(r=>r.path==='sim_a.py')
    expect(sim?.alternatives).toContain('claude/demo_proj/02_work/calc/sim_a.py')
    expect(prepared.refs.some(r=>r.path==='季度 汇总 2026.md')).toBe(true)
    const html=renderToStaticMarkup(createElement(ChatMarkdown,{value:prepared.markdown,ctx:{root:mountRoot,cwd:prepared.cwd,open:()=>{}}}))
    expect(html).toContain('<span>summary_2026.md</span></button>')
    expect(html).toContain('<span>sim_a.py</span></button>')
    expect(html).toContain('<span>季度 汇总 2026.md</span></button>')
    expect(html).toContain('data-file-type="folder"')
    expect(html).toContain('<span>02_work/calc</span></button>')
  })

  it('挂载根或子目录会话中，通过 Bash 构建产物（如 `黎曼猜想互动_v2.html`）自动关联项目候选并可经 BFS 打开',async()=>{
    const mountRoot='/opt/claude-code/workspace/claude'
    const msg='已修好并重新构建 `黎曼猜想互动_v2.html`。'

    // 1. 挂载根 + Bash 命令 cd /workspace/claude/RH_demo/web（同时忽略 .tmp 临时目录）
    const bashRefs=extractBashWorkspaceRefs('Q=/workspace/claude/.tmp/qa_end && cd /workspace/claude/RH_demo/web && node tools/build.cjs','/workspace/claude',mountRoot)
    expect(bashRefs.some(r=>r.path.includes('.tmp') || r.root?.includes('.tmp'))).toBe(false)
    const fromBash=deliveryMessage(msg,'/workspace/claude',mountRoot,bashRefs)
    const ref1=fromBash.refs.find(r=>r.path==='黎曼猜想互动_v2.html')!
    expect(ref1).toBeDefined()
    expect(ref1.siblingCandidates).toContainEqual({
      root:'/opt/claude-code/workspace/claude/RH_demo',
      path:'黎曼猜想互动_v2.html',
    })
    // findDelivery 在挂载根 find 报错时自动回退到 siblingCandidates 中的具体项目执行 BFS 查找
    const inspect=async(path:string,targetRoot?:string)=>{
      if(targetRoot==='/opt/claude-code/workspace/claude/RH_demo' && path==='dist/黎曼猜想互动_v2.html')return {kind:'file'}
      throw missing
    }
    const find=vi.fn(async(_name:string,targetRoot?:string)=>{
      if(!targetRoot)throw Error('尚未定位到具体项目，请使用完整项目路径')
      if(targetRoot==='/opt/claude-code/workspace/claude/RH_demo')return {complete:true,matches:['dist/黎曼猜想互动_v2.html']}
      return {complete:true,matches:[]}
    })
    await expect(findDelivery(ref1,inspect,find)).resolves.toEqual({
      root:'/opt/claude-code/workspace/claude/RH_demo',
      path:'dist/黎曼猜想互动_v2.html',
      info:{kind:'file'},
    })

    // 2. 挂载根 + 消息 cwd 位于项目子目录 RH_demo/web：可识别出所属项目根 RH_demo 供 exists-batch 开启项目内 BFS
    const fromMountCwd=deliveryMessage(msg,'/workspace/claude/RH_demo/web',mountRoot)
    const ref2=fromMountCwd.refs.find(r=>r.path==='RH_demo/web/黎曼猜想互动_v2.html')!
    expect(ref2).toBeDefined()
    expect(mentionedProjectFromMountPath(mountRoot,ref2.path)).toEqual({
      root:'/opt/claude-code/workspace/claude/RH_demo',
      path:'web/黎曼猜想互动_v2.html',
    })

    // 3. 会话根本身为深层子目录 .../RH_demo/web：自动把所属受管项目根 .../RH_demo 加入候选，定位上级产物
    const subRoot='/opt/claude-code/workspace/claude/RH_demo/web'
    const fromSubRoot=deliveryMessage(msg,subRoot,subRoot)
    const ref3=fromSubRoot.refs.find(r=>r.path==='黎曼猜想互动_v2.html')!
    expect(ref3).toBeDefined()
    expect(ref3.siblingCandidates).toContainEqual({
      root:'/opt/claude-code/workspace/claude/RH_demo',
      path:'黎曼猜想互动_v2.html',
    })
  })
})
