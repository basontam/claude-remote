import { contextBridge, ipcRenderer } from 'electron'
import type { ControlRequest, ControlTarget } from '../shared/sessionControls'

contextBridge.exposeInMainWorld('ttmuxSessionControls', (target:ControlTarget, request:ControlRequest) =>
  ipcRenderer.invoke('remote:session-controls', target, request))
