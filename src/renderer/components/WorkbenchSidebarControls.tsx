import React from 'react'
import Icon from './WorkbenchIcon'
import SidebarToggle from './SidebarToggle'

const products = [
  { id:'ttmux', label:'会话终端' },
  { id:'ServerSync', label:'双端同步' },
] as const
export type WorkbenchProduct = typeof products[number]['id']

export function ProductTabs({product,onProduct}:{product:WorkbenchProduct;onProduct:(value:WorkbenchProduct)=>void}){
  return <div className="workbench-products" role="group" aria-label="工作台">
    {products.map(({id,label})=><button type="button" key={id} aria-pressed={product===id}
      onClick={event=>{event.currentTarget.closest('details')?.removeAttribute('open');onProduct(id)}}>{label}</button>)}
  </div>
}

export function ThemeButtons({dark,onDark}:{dark:boolean;onDark:(value:boolean)=>void}){
  return <div className="workbench-themes" role="group" aria-label="外观">
    <button type="button" aria-label="切换至浅色" title="浅色主题" aria-pressed={!dark} onClick={()=>onDark(false)}><Icon name="sun"/></button>
    <button type="button" aria-label="切换至深色" title="深色主题" aria-pressed={dark} onClick={()=>onDark(true)}><Icon name="moon"/></button>
  </div>
}

export function WorkbenchSidebarRail({onExpand,products,themes,dark}:{onExpand:()=>void;products:React.ReactNode;themes:React.ReactNode;dark:boolean}){
  function closeOnEscape(event:React.KeyboardEvent<HTMLDetailsElement>){
    if(event.key!=='Escape'||!event.currentTarget.open)return
    event.stopPropagation()
    event.currentTarget.open=false
    event.currentTarget.querySelector('summary')?.focus()
  }
  return <nav className="workbench-rail" aria-label="侧栏快捷入口">
    <SidebarToggle expanded={false} onClick={onExpand}/>
    <details onKeyDown={closeOnEscape} onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget))event.currentTarget.open=false}}>
      <summary aria-label="切换工作台" title="切换工作台"><Icon name="grid"/></summary>
      <div className="workbench-rail-menu">{products}</div>
    </details>
    <details className="workbench-rail-theme" onKeyDown={closeOnEscape} onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget))event.currentTarget.open=false}}>
      <summary aria-label="切换主题" title="切换主题"><Icon name={dark?'moon':'sun'}/></summary>
      <div className="workbench-rail-menu">{themes}</div>
    </details>
  </nav>
}
