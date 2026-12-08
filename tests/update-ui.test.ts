import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { formatReleaseDate, parseReleaseNoteSections } from '../src/renderer/utils/releaseNotes'
import AppIconUpdateOverlay, { iosRemainingSectorPath } from '../src/renderer/components/AppIconUpdateOverlay'
import UpdateConfirmDialog from '../src/renderer/components/UpdateConfirmDialog'

describe('客户端更新内容确认弹窗与 iOS 风格图标顺时针扇形进度', () => {
  it('解析 GitHub Release 说明为结构化主要更新内容并跳过下载与校验段落', () => {
    const md = [
      '# Claude Remote v1.0.23',
      '',
      '### 主要更新',
      '- **执行流整合**：运行中直接展示 Claude 中间正文，结束后按方案 B 一并折叠',
      '- 修复 `终端模式` 发消息时动作先于用户文字出现的问题',
      '',
      '### 体验优化',
      '- 状态改为以[终端实时态](https://example.com)为准',
      '',
      '### Checksums',
      '| File | SHA-256 |',
      '| --- | --- |',
      '| Claude-Remote-1.0.23-x64-setup.exe | abc123 |',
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
        items: ['状态改为以终端实时态为准'],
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
