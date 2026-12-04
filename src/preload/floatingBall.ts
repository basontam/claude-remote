// 悬浮球 preload — 暴露状态更新和操作 API
import { contextBridge, ipcRenderer } from 'electron'

if (location.search === '?notice') {
  contextBridge.exposeInMainWorld('ballNotice', {
    read: () => ipcRenderer.invoke('ball:notice', 'read'),
    action: (action: 'open' | 'close', id: number) => ipcRenderer.invoke('ball:notice', action, id),
    subscribe: (fn: (notice: unknown) => void) => ipcRenderer.on('ball:noticeChanged', (_, notice) => fn(notice)),
  })
} else contextBridge.exposeInMainWorld('floatingBall', {
  // 沙箱预加载单独打包，每个窗口独立注册自己的 IPC 监听。
  remoteQuota:{
    read:target=>ipcRenderer.invoke('remoteQuota:read',target),
    onUpdate:callback=>{
      const listener=(_event:Electron.IpcRendererEvent,reading:import('../shared/remoteQuota').RemoteQuotaReading)=>callback(reading)
      ipcRenderer.on('remoteQuota:updated',listener)
      return ()=>{ipcRenderer.removeListener('remoteQuota:updated',listener)}
    },
  } satisfies import('../shared/remoteQuota').RemoteQuotaAPI,
  onQuotaTarget:(callback:(id:number|null)=>void)=>{
    const listener=(_event:Electron.IpcRendererEvent,id:number|null)=>callback(id)
    ipcRenderer.on('ball:quotaTarget',listener)
    return ()=>{ipcRenderer.removeListener('ball:quotaTarget',listener)}
  },
  // 接收 ClaudeState 广播
  onStateUpdate: (callback: (state: any) => void) => {
    ipcRenderer.on('claude:update', (_event, states: Record<number, any>) => {
      callback(states)
    })
  },
  // 接收窗口移动事件（驱动液面晃动）
  onMoved: (callback: (dx: number,dy:number) => void) => {
    ipcRenderer.on('floatingBall:moved', (_event, dx: number,dy:number) => {
      callback(dx,dy)
    })
  },
  // 接收新的审批请求
  onApprovalNew: (callback: (approval: { id: number; tool: string; toolInput: any; timestamp: number }) => void) => {
    ipcRenderer.on('approval:new', (_event, approval) => {
      callback(approval)
    })
  },
  // 接收审批数量更新
  onApprovalCount: (callback: (count: number, ids: number[]) => void) => {
    ipcRenderer.on('approval:count', (_event, count: number, ids: number[]) => {
      callback(count,ids)
    })
  },
  // 发送审批响应
  respondApproval: (approvalId: number, response: string) => ipcRenderer.invoke('floatingBall:approvalResponse', approvalId, response),
  // 复杂审批：销毁 socket（hook 回退到终端）并聚焦主窗口
  dismissToMain: (approvalId: number) => ipcRenderer.invoke('floatingBall:dismissToMain', approvalId),
  // 窗口动态 resize（弹窗展开/收起）；可传目标尺寸以适配不同面板高度
  resize: (expanded: boolean, size?: { w: number; h: number }) =>
    ipcRenderer.invoke('floatingBall:resize', expanded, size),
  // 聚焦主窗口
  focusMain: () => ipcRenderer.invoke('floatingBall:focusMain'),
  // 隐藏悬浮球
  hide: () => ipcRenderer.invoke('floatingBall:hide'),

  // ─── B1：非审批类事件队列（error / done）───
  dockHover:(value:boolean)=>ipcRenderer.invoke('ball:dockHover',value),
  onLayout: (fn: (layout: unknown) => void) => ipcRenderer.on('ball:layout', (_, layout) => fn(layout)),
  onDock:(fn:(edge:string|null,open:boolean)=>void)=>ipcRenderer.on('ball:dock',(_,edge,open)=>fn(edge,open)),
  currentQuotaState: async () => {
    const id = await ipcRenderer.invoke('claude:getActivePane')
    return { id, state: id == null ? undefined : await ipcRenderer.invoke('claude:state', id) }
  },
  quota:(provider:import('../shared/remoteQuota').LocalQuotaProvider,mode?:import('../shared/remoteQuota').LocalQuotaMode)=>
    ipcRenderer.invoke('ball:quotas',provider,mode),
  onQuotaUpdated:(callback:(provider:import('../shared/remoteQuota').LocalQuotaProvider,value:import('../shared/remoteQuota').LocalQuotaReading)=>void)=>{
    const listener=(_event:Electron.IpcRendererEvent,provider:import('../shared/remoteQuota').LocalQuotaProvider,value:import('../shared/remoteQuota').LocalQuotaReading)=>callback(provider,value)
    ipcRenderer.on('ball:quotaUpdated',listener)
    return ()=>ipcRenderer.removeListener('ball:quotaUpdated',listener)
  },
  drag:(action:'start'|'move'|'end',point?:{x:number;y:number})=>ipcRenderer.send('ball:drag',action,point),
  getEvents: () => ipcRenderer.invoke('ball:getEvents'),
  onDetail: (fn: (event: any) => void) => {
    const handler = (_: Electron.IpcRendererEvent, event: any) => fn(event)
    ipcRenderer.on('ball:detail', handler)
    return () => ipcRenderer.removeListener('ball:detail', handler)
  },
  onBallEvents: (callback: (events: any[]) => void) => {
    const handler = (_: Electron.IpcRendererEvent, events: any[]) => callback(events)
    ipcRenderer.on('ball:events', handler)
    return () => ipcRenderer.removeListener('ball:events', handler)
  },
  resolveEvent: (eventId: number) => ipcRenderer.invoke('ball:resolveEvent', eventId),
  clearEvents: () => ipcRenderer.invoke('ball:clearEvents'),

  // ─── B4：设置（免打扰 / 穿透 / 尺寸）+ 右键菜单 ───
  showSources: () => ipcRenderer.invoke('ball:showSources'),
  getSettings: () => ipcRenderer.invoke('ball:getSettings'),
  setSetting: (key: string, value: any) => ipcRenderer.invoke('ball:setSetting', key, value),
  onSettings: (callback: (s: any) => void) => {
    ipcRenderer.on('ball:settings', (_event, s) => callback(s))
  },
  onSize: (callback: (size: number) => void) => {
    ipcRenderer.on('ball:size', (_event, size: number) => callback(size))
  },
  showMenu: () => ipcRenderer.invoke('ball:showMenu'),

  // ─── B5：点击迷你面板中的会话 → 聚焦对应 pane ───
  focusPane: (paneId: number) => ipcRenderer.invoke('ball:focusPane', paneId),

  // ─── 当前活跃 pane（悬浮球优先显示它的会话）───
  getActivePane: () => ipcRenderer.invoke('claude:getActivePane'),
  onActivePane: (callback: (paneId: number) => void) => {
    ipcRenderer.on('ball:activePane', (_event, paneId: number) => callback(paneId))
  },
})
