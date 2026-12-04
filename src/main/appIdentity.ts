import { app } from 'electron'
import { mkdirSync } from 'node:fs'

export const WINDOWS_APP_ID = 'com.ttmux.app'

export function configureAppIdentity() {
  // 在更改显示名之前固定 Electron 原有配置路径，也保留显式指定的配置目录。
  const userData = app.getPath('userData')
  mkdirSync(userData, { recursive: true })
  app.setPath('userData', userData)
  app.setName('Claude Remote')
}
