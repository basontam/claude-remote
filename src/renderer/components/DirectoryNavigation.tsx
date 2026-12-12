import React from 'react'
import Icon from './WorkbenchIcon'
import './DirectoryNavigation.css'

export default function DirectoryNavigation({up,refresh,canGoUp,disabled,children}:{
  up:()=>void; refresh:()=>void; canGoUp:boolean; disabled:boolean; children?:React.ReactNode
}) {
  return <div className="file-navigation-tools">
    <button type="button" title="上一级" aria-label="上一级" disabled={disabled || !canGoUp} onClick={up}><Icon name="back"/><span>上一级</span></button>
    <button type="button" title="刷新" aria-label="刷新" disabled={disabled} onClick={refresh}><Icon name="reload"/><span>刷新</span></button>
    {children && <span className="file-navigation-actions">{children}</span>}
  </div>
}
