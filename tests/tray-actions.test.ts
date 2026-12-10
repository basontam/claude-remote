import {afterEach,expect,it,vi} from 'vitest'
import {EventEmitter} from 'node:events'

const {tracker}=vi.hoisted(()=>({tracker:{tray:null as any}}))
vi.mock('electron',async()=>{
  const {EventEmitter}=await import('node:events')
  class Tray extends EventEmitter{
    setToolTip=vi.fn()
    setContextMenu=vi.fn()
    popUpContextMenu=vi.fn()
    destroy=vi.fn()
    constructor(){super();tracker.tray=this}
  }
  return {Tray,Menu:{buildFromTemplate:(items:unknown[])=>Object.assign(new EventEmitter(),{items})},app:{isPackaged:false,getName:()=> 'Claude Remote',focus:vi.fn()},nativeImage:{createFromPath:()=>({isEmpty:()=>false})}}
})
vi.mock('../src/main/floatingBall',()=>({applyBallSettingsFromConfig:vi.fn(),setFloatingBallVisible:vi.fn()}))
vi.mock('../src/main/config',()=>({loadConfig:()=>({}),saveConfig:vi.fn()}))
import {createTray,destroyTray} from '../src/main/tray'

afterEach(()=>destroyTray())
it('托盘左键恢复并聚焦主窗，右键单独打开菜单',()=>{
  const invalidate=vi.fn()
  const win={isDestroyed:()=>false,isMinimized:()=>true,isFullScreen:()=>true,restore:vi.fn(),isAlwaysOnTop:()=>false,setAlwaysOnTop:vi.fn(),show:vi.fn(),focus:vi.fn(),moveTop:vi.fn(),webContents:{invalidate}}
  createTray(()=>win as any)
  const tray=tracker.tray
  expect(tray).toBeInstanceOf(EventEmitter)
  expect(tray.setToolTip).toHaveBeenCalledWith('Claude Remote')
  expect(tray.setContextMenu.mock.lastCall[0].items[0].label).toBe('显示 Claude Remote')
  tray.emit('click')
  expect(win.restore).toHaveBeenCalledOnce()
  expect(win.show).toHaveBeenCalledOnce()
  expect(win.focus).toHaveBeenCalledOnce()
  if(process.platform==='darwin'){
    expect(win.setAlwaysOnTop).not.toHaveBeenCalled()
    expect(invalidate).toHaveBeenCalledOnce()
  }
  expect(tray.popUpContextMenu).not.toHaveBeenCalled()
  tray.emit('right-click')
  expect(tray.popUpContextMenu).toHaveBeenCalledOnce()
  expect(win.show).toHaveBeenCalledOnce()
})

