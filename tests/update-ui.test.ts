import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatReleaseDate, parseReleaseNoteSections, releaseHighlights } from '../src/renderer/utils/releaseNotes'
import UpdateBar from '../src/renderer/components/UpdateBar'
import TitleBar from '../src/renderer/components/TitleBar'
import UpdateConfirmDialog from '../src/renderer/components/UpdateConfirmDialog'
import { useAppUpdater } from '../src/renderer/utils/useAppUpdater'

vi.mock('../src/renderer/utils/useAppUpdater', () => ({ useAppUpdater: vi.fn() }))

afterEach(() => vi.unstubAllGlobals())

describe('客户端更新交互与弹窗渲染', () => {
  it('解析 GitHub Release 说明为结构化主要更新内容并跳过下载与校验段落', () => {
    const md = [
      '# Claude Remote v1.0.24',
      '',
      '### 主要更新',
      '- **执行流整合**：结束后折叠',
      '- 修复 `终端模式` 问题',
      '',
      '### 体验优化',
      '- 状态改为以[终端实时态](https://example.com)为准',
      '',
      '### Checksums',
      '| File | SHA-256 |',
      '| --- | --- |',
      '| Claude-Remote-1.0.24-x64-setup.exe | abc123 |',
    ].join('\n')

    expect(parseReleaseNoteSections(md)).toEqual([
      {
        heading: '主要更新',
        items: [
          '执行流整合：结束后折叠',
          '修复 终端模式 问题',
        ],
      },
      {
        heading: '体验优化',
        items: ['状态改为以终端实时态为准'],
      },
    ])
    expect(formatReleaseDate('2026-12-08T04:00:00Z')).toMatch(/2026/)
    expect(formatReleaseDate('invalid')).toBe('')
  })

  it.each([
    ['available', '新版本 v2.0', '更新', '↓ 更新 v2.0'],
    ['downloading', '更新中', '45%', '下载更新 45%'],
    ['downloaded', '重启以更新', '↻', '重启更新 v2.0'],
    ['installing', '正在重启', '…', '正在静默更新…'],
    ['error', '更新失败', '重试', ''],
    ['idle', '', '', ''],
  ] as const)('侧栏紧凑胶囊与标题栏在 %s 状态提供清晰反馈且无小图标遮罩', (status, label, meta, titleText) => {
    vi.mocked(useAppUpdater).mockReturnValue({
      status,
      currentVersion: '1.0.24',
      version: '2.0',
      progress: 45,
      justUpdated: status === 'idle',
      dismissed: false,
      waitingIdle: false,
      confirmOpen: false,
      error: status === 'error' ? '网络超时' : '',
      requestUpdate: vi.fn(),
      closeConfirm: vi.fn(),
      confirmUpdate: vi.fn(),
      startUpdate: vi.fn(),
      installNow: vi.fn(),
      dismiss: vi.fn(),
      dismissJustUpdated: vi.fn(),
    })
    const title = renderToStaticMarkup(createElement(TitleBar))
    expect(title).not.toContain('desk-mark-overlay')
    expect(title).toContain('window-actions')
    if (titleText) expect(title).toContain(titleText)
    if (status === 'idle') expect(title).toContain('✓ 已更新至 v1.0.24')

    const bar = renderToStaticMarkup(createElement(UpdateBar))
    if (status === 'idle') {
      expect(bar).toBe('')
      return
    }
    expect(bar).toContain('update-bar-pill')
    expect(bar).toContain(label)
    expect(bar).toContain(meta)
    expect(bar.includes('disabled')).toBe(status === 'downloading' || status === 'installing')
  })

  it('更新摘要保留三条不同的首句，过滤纯链接并限制长度', () => {
    expect(releaseHighlights('### 更新\n- 会话同步。其他描述\n- 会话同步。\n- https://example.com\n- ' + '甲'.repeat(90) + '\n- 文件操作\n- 第四条')).toEqual(['会话同步。','甲'.repeat(87)+'…','文件操作'])
  })

  it('确认弹窗保留外框、主要更新内容与取消/确认入口', () => {
    const html = renderToStaticMarkup(createElement(UpdateConfirmDialog, {
      open: true,
      currentVersion: '1.0.23',
      version: '1.0.24',
      releaseNotes: '### 新功能\n- 侧栏紧凑更新胶囊',
      releaseDate: '2026-12-08T04:00:00Z',
      onCancel: () => {},
      onConfirm: () => {},
    }))
    expect(html).toContain('update-confirm-notes-frame')
    expect(html).toContain('https://github.com/basontam/claude-remote/releases/tag/v1.0.24')
    expect(html).toContain('在 GitHub 查看完整说明')
    for (const text of ['发现新版本 v1.0.24', '主要更新内容', '侧栏紧凑更新胶囊', '暂不更新', '确定更新']) {
      expect(html).toContain(text)
    }
  })
})
