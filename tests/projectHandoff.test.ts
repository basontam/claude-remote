import {describe,expect,it} from 'vitest'
import {handoffKey,handoffNote} from '../src/renderer/utils/projectHandoff'

const a={host:'qa',session:'one',claudeSessionId:'one',root:'/workspace',attachmentRoot:'/project/a'}
const b={...a,claudeSessionId:'two',session:'two',attachmentRoot:'/project/b'}
function notes(){
  const data=new Map<string,string>()
  return {setItem:(key:string,value:string)=>data.set(key,value),getItem:(key:string)=>data.get(key)??null}
}
describe('项目交接隔离',()=>{
  it('改绑、主机和未绑定会话相互隔离，同一绑定项目可跨会话沿用',()=>{
    const storage=notes()
    storage.setItem(handoffKey(a),'只属于 A')
    expect(handoffNote(b,storage).note).toBe('')
    expect(handoffNote({...b,attachmentRoot:'/project//a/'},storage).note).toBe('只属于 A')
    expect(handoffNote({...a,host:'qa-other'},storage).note).toBe('')
    expect(handoffKey({...a,attachmentRoot:null})).not.toBe(handoffKey({...b,attachmentRoot:null}))
  })
  it('保留旧启动根笔记供手动恢复，已保存的空笔记不会再次导入',()=>{
    const storage=notes()
    storage.setItem('project-handoff:'+JSON.stringify(['qa','/workspace']),'旧记录')
    expect(handoffNote(b,storage)).toEqual({note:'',legacy:'旧记录',origin:'/workspace'})
    storage.setItem(handoffKey(b),'')
    expect(handoffNote(b,storage)).toEqual({note:''})
  })
  it('旧格式精确绑定到同一个未关联项目的会话时直接沿用',()=>{
    const storage=notes(),unbound={...a,root:undefined,attachmentRoot:null}
    storage.setItem('project-handoff:'+JSON.stringify(['qa','one']),'会话一')
    expect(handoffNote(unbound,storage).note).toBe('会话一')
    expect(handoffNote({...unbound,claudeSessionId:'two'},storage).note).toBe('')
  })
})
