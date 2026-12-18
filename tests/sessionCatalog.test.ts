import {afterEach,expect,it,vi} from 'vitest'
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {catalogKey,lkgCatalogKey,SessionCatalog} from '../src/main/sessionCatalog'

const fixture=vi.hoisted(()=>({getSessionCatalog:vi.fn()}))
vi.mock('electron',()=>({app:{},dialog:{},ipcMain:{},BrowserWindow:{},shell:{}}))
vi.mock('../src/main/sessionControls',()=>({getSessionCatalog:fixture.getSessionCatalog}))
import {readCreationCatalog} from '../src/main/workbench'

const directories:string[]=[]
const scope='a'.repeat(64)
const models=catalogKey('alpha',scope,'model')!
async function location() {
  const dir=await mkdtemp(join(tmpdir(),'ttmux-options-'))
  directories.push(dir)
  return join(dir,'options.json')
}
afterEach(async()=>{await Promise.all(directories.splice(0).map(dir=>rm(dir,{recursive:true,force:true})))})
it('不同主机、身份、版本范围和强度所依赖的当前模型分别记忆',()=>{
  expect(catalogKey('alpha',scope,'model','其他')).toBe(models)
  expect(catalogKey('beta',scope,'model')).not.toBe(models)
  expect(catalogKey('alpha','b'.repeat(64),'model')).not.toBe(models)
  expect(catalogKey('alpha',scope,'effort','甲')).not.toBe(catalogKey('alpha',scope,'effort','乙'))
  expect(catalogKey('alpha',undefined,'model')).toBeUndefined()
  expect(catalogKey('alpha',scope,'effort')).toBeUndefined()
})
it('退出重启、并发写入、失效与时钟回拨',async()=>{
  let clock=2000
  const filename=await location()
  const first=new SessionCatalog(filename,()=>clock)
  const effort=catalogKey('alpha',scope,'effort','甲')
  await Promise.all([first.save(models,['甲','乙']),first.save(effort,['低','高'])])
  const next=new SessionCatalog(filename,()=>clock)
  expect((await next.get(models))?.choices).toEqual(['甲','乙'])
  expect((await next.get(effort))?.choices).toEqual(['低','高'])
  const data=await readFile(filename,'utf8')
  expect(data).not.toContain('alpha')
  expect(data).not.toContain(scope)
  clock--
  expect(await next.get(models)).toBeUndefined()
  clock+=86400001
  expect(await next.get(models)).toBeUndefined()
})
it('损坏的磁盘内容和无效菜单均可恢复',async()=>{
  const filename=await location()
  await writeFile(filename,'{broken')
  const cache=new SessionCatalog(filename)
  expect(await cache.get(models)).toBeUndefined()
  await cache.save(models,['甲','甲'])
  expect(await cache.get(models)).toBeUndefined()
  await cache.save(models,['甲'])
  expect((await cache.get(models))?.choices).toEqual(['甲'])
})

it('同一实际型号可对应多个原生别名，重启保持远端顺序和未知型号',async()=>{
  const filename=await location(),cache=new SessionCatalog(filename)
  const labels=['Default','Opus','Gateway','Tenant']
  const types=['Opus 5.5','Opus 5.5','gateway/model-r7',null]
  await cache.save(models,labels,types)
  types[0]='Changed'
  const restored=await new SessionCatalog(filename).get(models)
  expect(restored?.choices).toEqual(labels)
  expect(restored?.modelTypes).toEqual(['Opus 5.5','Opus 5.5','gateway/model-r7',null])
  await cache.save(models,labels,['Opus 7.0'])
  await cache.save(models,labels,['$5 per Mtok','Good for coding',null,null])
  expect((await cache.get(models))?.modelTypes).toEqual(restored?.modelTypes)
})

it('新建只读取同主机同范围且有效期内的候选，强度按原生当前型号精确匹配',async()=>{
  let now=3000
  const store=new SessionCatalog(await location(),()=>now)
  fixture.getSessionCatalog.mockReset().mockResolvedValue(store)
  const model='claude-sonnet-4-6'
  const labels=['Default','Sonnet']
  const types=['Sonnet 4.6',null]
  await store.save(models,labels,types)
  await store.save(catalogKey('alpha',scope,'effort',model),['low','high'])
  expect(await readCreationCatalog('alpha',undefined,model)).toBeUndefined()
  expect(fixture.getSessionCatalog).not.toHaveBeenCalled()
  expect(await readCreationCatalog('beta',scope,model)).toBeUndefined()
  expect(await readCreationCatalog('alpha','b'.repeat(64),model)).toBeUndefined()
  expect(await readCreationCatalog('alpha',scope,'sonnet')).toMatchObject({scope,model:labels,modelTypes:types})
  expect((await readCreationCatalog('alpha',scope,undefined))?.effort).toBeUndefined()
  expect((await readCreationCatalog('alpha',scope,undefined,'sonnet'))?.effort).toBeUndefined()
  expect((await readCreationCatalog('alpha',scope,'claude-opus-5-5',model))?.effort).toBeUndefined()
  expect(await readCreationCatalog('alpha',scope,undefined,model)).toMatchObject({
    effort:['low','high'], effortModel:model, effortModelSource:'configured',
  })
  expect(await readCreationCatalog('alpha',scope,model)).toEqual({
    scope, model:labels, modelTypes:types, effort:['low','high'], effortModel:model, effortModelSource:'native',
    expires:{model:now+86400000,effort:now+86400000},
  })
  now+=86400000
  expect(await readCreationCatalog('alpha',scope,model)).toBeUndefined()
})

it('主机级 LKG 兜底键同样使用哈希隔离，不泄露明文主机名与模型名',async()=>{
  const filename=await location()
  const cache=new SessionCatalog(filename)
  const modelLkg=lkgCatalogKey('alpha-host','model')!
  const effortLkgA=lkgCatalogKey('alpha-host','effort','claude-opus-4-6')!
  const effortLkgB=lkgCatalogKey('alpha-host','effort','claude-sonnet-4-6')!
  expect(modelLkg).toMatch(/^[0-9a-f]{64}$/)
  expect(modelLkg).not.toBe(lkgCatalogKey('beta-host','model'))
  expect(effortLkgA).not.toBe(effortLkgB)
  expect(lkgCatalogKey('alpha-host','effort')).toBeUndefined()
  await cache.save(modelLkg,['Opus','Sonnet'],['Opus 4.6','Sonnet 4.6'])
  await cache.save(effortLkgA,['low','high'])
  const raw=await readFile(filename,'utf8')
  expect(raw).not.toContain('alpha-host')
  expect(raw).not.toContain('claude-opus-4-6')
  expect((await new SessionCatalog(filename).get(modelLkg))?.choices).toEqual(['Opus','Sonnet'])
  expect((await new SessionCatalog(filename).get(effortLkgA))?.choices).toEqual(['low','high'])
})

it('旧目录重启后仍能本地展示，但不能用作已核实的提交目录',async()=>{
  let now=1000
  const path=await location()
  const key=lkgCatalogKey('alpha','model')
  await new SessionCatalog(path,()=>now).save(key,['Opus','Sonnet'])
  now+=102*3600000
  const next=new SessionCatalog(path,()=>now)
  expect(await next.get(key)).toBeUndefined()
  expect((await next.preview(key))?.choices).toEqual(['Opus','Sonnet'])
  expect(await next.preview(lkgCatalogKey('beta','model'))).toBeUndefined()
  now+=30*86400000
  expect(await next.preview(key)).toBeUndefined()
})
