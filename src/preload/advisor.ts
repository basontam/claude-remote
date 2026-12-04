import { contextBridge, ipcRenderer } from 'electron'
import type { AdvisorAPI } from '../shared/advisor'

const advisor:AdvisorAPI = request=>ipcRenderer.invoke('remote:advisor',request)
contextBridge.exposeInMainWorld('ttmuxAdvisor',advisor)
