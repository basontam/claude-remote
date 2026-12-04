import { afterEach, expect, test, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pkg from '../package.json'
import { configureAppIdentity, WINDOWS_APP_ID } from '../src/main/appIdentity'

const { app } = vi.hoisted(() => ({
  app: { getPath: vi.fn(), setPath: vi.fn(), setName: vi.fn() },
}))
vi.mock('electron', () => ({ app }))
afterEach(() => vi.resetAllMocks())

test('安装器沿用既有 GUID、安装目录和进程文件名', () => {
  const require = createRequire(import.meta.url)
  const { AppInfo } = require('app-builder-lib/out/appInfo')
  const { getWindowsInstallationDirName } = require('app-builder-lib/out/targets/targetUtil')
  const { UUID } = require('builder-util-runtime')
  const info = new AppInfo({ metadata: pkg, config: pkg.build }, undefined, pkg.build.win)

  expect(info.productName).toBe('Claude Remote')
  expect(info.productFilename + '.exe').toBe('ttmux.exe')
  expect(getWindowsInstallationDirName(info, true)).toBe('ttmux')
  expect(pkg.name).toBe('ttmux')
  expect(info.id).toBe('com.ttmux.app')
  expect(info.id).toBe(WINDOWS_APP_ID)
  expect(pkg.build.nsis.guid).toBe(UUID.v5(info.id, UUID.parse('50e065bc-3134-11e6-9bab-38c9862bdaf3')))
  expect(pkg.build.nsis.guid).toBe('672ab535-4d96-5977-a86d-5bc9aa706217')
  expect(pkg.build.nsis.shortcutName).toBe(info.productName)
  expect(pkg.build.nsis.deleteAppDataOnUninstall).toBe(false)
  expect(pkg.build.nsis.artifactName).toBe('Claude-Remote-${version}-${arch}-setup.${ext}')
})

test.each(['ttmux', '指定配置目录'])('改显示名前固定原配置目录 %s', folder => {
  const root = mkdtempSync(join(tmpdir(), 'claude-remote-profile-'))
  try {
    const profile = join(root, folder)
    app.getPath.mockReturnValue(profile)
    app.setPath.mockImplementation(() => expect(existsSync(profile)).toBe(true))
    configureAppIdentity()
    expect(app.getPath).toHaveBeenCalledWith('userData')
    expect(app.setPath).toHaveBeenCalledWith('userData', profile)
    expect(app.setName).toHaveBeenCalledWith('Claude Remote')
    expect(app.setPath.mock.invocationCallOrder[0]).toBeLessThan(app.setName.mock.invocationCallOrder[0])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
