import { afterEach, expect, it, vi } from 'vitest'
import { newRemoteSession } from '../src/renderer/utils/newRemoteSession'

const host = 'test-host'
const id = 'aabbccdd-aabb-4cdd-8abb-aabbccddeeff'
const name = '新会话'
const binding = { host, session: 'ttmux-claude--' + id, claudeSessionId: id }

afterEach(() => vi.unstubAllGlobals())

it('新主机只准备一次启动，旧主机走原创建入口并复用同一个 UUID', async () => {
  const prepareNewSession = vi.fn().mockResolvedValueOnce({ directLaunch: true })
    .mockResolvedValueOnce({ directLaunch: false })
  const request = vi.fn().mockResolvedValue(binding)
  vi.stubGlobal('window', { ttmux: { remote: { prepareNewSession }, workbench: { request } } })
  expect(await newRemoteSession(host, id, name)).toMatchObject({ remote: binding, freshLaunch: { title: name } })
  expect(request).not.toHaveBeenCalled()
  expect(await newRemoteSession(host, id, name)).toMatchObject({ remote: binding, freshLaunch: undefined })
  expect(request).toHaveBeenCalledExactlyOnceWith({ op: 'newClaude', host, id, name })
})
