const {contextBridge, ipcRenderer} = require('electron')
contextBridge.exposeInMainWorld('fixtureBridge', {
  preview:entry=>ipcRenderer.invoke('fixture:preview',entry),
  release:id=>ipcRenderer.invoke('fixture:release',id),
  capture:()=>ipcRenderer.invoke('fixture:capture'),
  resize:width=>ipcRenderer.invoke('fixture:resize',width),
  click:point=>ipcRenderer.invoke('fixture:click',point),
  tab:()=>ipcRenderer.invoke('fixture:tab'),
  popup:guest=>ipcRenderer.invoke('fixture:popup',guest),
  onOpenTab:fn=>{const listener=(_e,payload)=>fn(payload);ipcRenderer.on('browser:open-tab',listener);return ()=>ipcRenderer.removeListener('browser:open-tab',listener)},
})
