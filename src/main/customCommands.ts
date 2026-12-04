// 自定义命令 — 读取 ttmux.json / cmux.json
import { ipcMain } from 'electron'
import { readFileSync, existsSync } from 'fs'
import { join } from 'path'

export interface CustomCommand {
  id: string
  name: string
  command: string
  description?: string
  args?: string[]
  cwd?: string
  shortcut?: string
}

export function setupCustomCommandsIPC() {
  ipcMain.handle('commands:load', (_event, cwd: string) => {
    const candidates = ['ttmux.json', 'cmux.json', '.ttmux.json', '.cmux.json']
    for (const name of candidates) {
      const path = join(cwd, name)
      if (existsSync(path)) {
        try {
          const raw = readFileSync(path, 'utf-8')
          const config = JSON.parse(raw)
          if (Array.isArray(config.commands)) {
            return config.commands as CustomCommand[]
          }
        } catch (e: any) {
          console.error(`Failed to parse ${path}:`, e.message)
        }
      }
    }
    return []
  })
}
