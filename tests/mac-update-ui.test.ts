import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { formatReleaseDate, parseReleaseNoteSections } from '../src/renderer/utils/releaseNotes'
import AppIconUpdateOverlay, { iosRemainingSectorPath } from '../src/renderer/components/AppIconUpdateOverlay'
import UpdateConfirmDialog from '../src/renderer/components/UpdateConfirmDialog'

vi.mock('electron', () => ({
  app: { isPackaged: false, dock: { setIcon: vi.fn() } },
  nativeImage: { createFromPath: vi.fn(), createFromBitmap: vi.fn() },
}))
import { composeIosSectorOverlay } from '../src/main/macDockProgress'

describe('Mac 更新内容确认弹窗与 iOS 风格图标顺时针扇形进度', () => {
  it('解析 GitHub Release 说明为结构化主要更新内容并跳过下载与校验段落', () => {
    const md = [
      '# Claude Remote v1.0.23',
      '',
      '### 主要更新',
      '- **执行流整合**：运行中直接展示 Claude 中间正文，结束后按方案 B 一并折叠',
      '- 修复 `终端模式` 发消息时动作先于用户文字出现的问题',
      '',
      '### 体验优化',
      '- 灵动岛状态改为以[终端实时态](https://example.com)为准',
      '',
      '### Checksums',
      '| File | SHA-256 |',
      '| --- | --- |',
      '| Claude-Remote-1.0.23-macOS-arm64.dmg | abc123 |',
    ].join('\n')

    expect(parseReleaseNoteSections(md)).toEqual([
      {
        heading: '主要更新',
        items: [
          '执行流整合：运行中直接展示 Claude 中间正文，结束后按方案 B 一并折叠',
          '修复 终端模式 发消息时动作先于用户文字出现的问题',
        ],
      },
      {
        heading: '体验优化',
        items: ['灵动岛状态改为以终端实时态为准'],
      },
    ])
    expect(formatReleaseDate('2026-12-08T04:00:00Z')).toMatch(/2026/)
    expect(formatReleaseDate('invalid')).toBe('')
  })

  it('SVG 扇形路径按 12 点钟方向顺时针揭示并在 100% 时完全清空遮罩', () => {
    const p0 = iosRemainingSectorPath(0, 50, 50, 25)
    expect(p0).toContain('A 25 25 0 1 1')

    // 25%：12 点到 3 点揭示，剩余暗区从 3 点 (75, 50) 顺时针扫回 12 点 (50, 25)（大弧=1）
    const p25 = iosRemainingSectorPath(0.25, 50, 50, 25)
    expect(p25).toBe('M 50 50 L 75.000 50.000 A 25 25 0 1 1 50.000 25.000 Z')

    // 75%：12 点到 9 点揭示，剩余暗区从 9 点 (25, 50) 顺时针扫回 12 点 (50, 25)（大弧=0）
    const p75 = iosRemainingSectorPath(0.75, 50, 50, 25)
    expect(p75).toBe('M 50 50 L 25.000 50.000 A 25 25 0 0 1 50.000 25.000 Z')

    // 100%：遮罩清空
    expect(iosRemainingSectorPath(1, 50, 50, 25)).toBe('')
  })

  it('Dock 位图合成保留外圈透明像素、按顺时针揭示已完成扇区并暗化未完成扇区', () => {
    const size = 100
    const src = Buffer.alloc(size * size * 4, 0)
    // 在 10..90 的圆角区域内填充纯白不透明像素
    for (let y = 10; y < 90; y++) {
      for (let x = 10; x < 90; x++) {
        const idx = (y * size + x) * 4
        src[idx] = 255
        src[idx + 1] = 255
        src[idx + 2] = 255
        src[idx + 3] = 255
      }
    }
    const at25 = composeIosSectorOverlay(src, size, size, 0.25)
    const pixel = (buf: Buffer, x: number, y: number) => {
      const i = (y * size + x) * 4
      return [buf[i], buf[i + 1], buf[i + 2], buf[i + 3]]
    }
    // 透明外边距不受污染
    expect(pixel(at25, 2, 2)).toEqual([0, 0, 0, 0])
    // 外角（圆环外侧）被暗化
    expect(pixel(at25, 14, 14)[0]).toBeLessThan(150)
    // 圆内 12->3 点象限（右上：dx=+12, dy=-12）已完成 -> 保持高亮原色
    expect(pixel(at25, 62, 38)[0]).toBeGreaterThan(240)
    // 圆内 9->12 点象限（左上：dx=-12, dy=-12）未完成 -> 保持暗色扇区
    expect(pixel(at25, 38, 38)[0]).toBeLessThan(150)

    // 100% 时圆内所有象限均恢复高亮
    const at100 = composeIosSectorOverlay(src, size, size, 1)
    expect(pixel(at100, 38, 38)[0]).toBeGreaterThan(240)
    expect(pixel(at100, 62, 62)[0]).toBeGreaterThan(240)
  })

  it('确认弹窗与图标扇形遮罩可正常渲染主要更新内容和状态属性', () => {
    const dialogHtml = renderToStaticMarkup(createElement(UpdateConfirmDialog, {
      open: true,
      currentVersion: '1.0.22',
      version: '1.0.23',
      releaseNotes: '### 新功能\n- 图标顺时针扇形更新进度',
      releaseDate: '2026-12-08T04:00:00Z',
      onCancel: () => {},
      onConfirm: () => {},
    }))
    expect(dialogHtml).toContain('发现新版本 v1.0.23')
    expect(dialogHtml).toContain('主要更新内容')
    expect(dialogHtml).toContain('图标顺时针扇形更新进度')
    expect(dialogHtml).toContain('暂不更新')
    expect(dialogHtml).toContain('确定更新')

    const overlayHtml = renderToStaticMarkup(createElement(AppIconUpdateOverlay, { progress: 42 }))
    expect(overlayHtml).toContain('desk-mark-overlay')
    expect(overlayHtml).toContain('<path')
  })
})
