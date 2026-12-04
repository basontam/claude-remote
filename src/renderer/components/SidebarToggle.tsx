import React from 'react'
import Icon from './WorkbenchIcon'

export default function SidebarToggle({expanded,onClick}:{expanded:boolean;onClick:()=>void}){
  const label=expanded?'收起侧边栏':'展开侧边栏'
  return <button type="button" className="sidebar-toggle" aria-label={label} aria-expanded={expanded} title={label} onClick={onClick}><Icon name="sidebar"/></button>
}
