import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { formatReleaseDate, parseReleaseNoteSections, releaseHighlights } from '../src/renderer/utils/releaseNotes'
import UpdateBar from '../src/renderer/components/UpdateBar'
import TitleBar from '../src/renderer/components/TitleBar'
import UpdateConfirmDialog from '../src/renderer/components/UpdateConfirmDialog'
import { useAppUpdater } from '../src/renderer/utils/useAppUpdater'

vi.mock('../src/renderer/utils/useAppUpdater', () => ({useAppUpdater: vi.fn()}))
vi.mock('electron', () => ({app: {}, nativeImage: {}, systemPreferences: {}}))
import { composeDockFrame } from '../src/main/macDockProgress'

afterEach(() => vi.unstubAllGlobals())

describe('Mac 更新', () => {
  it('解析主要更新内容并跳过下载与校验段落', () => {
    const md = '# Claude Remote v1.0.23\n### 主要更新\n- **执行流整合**：结束后折叠\n- 修复 `终端模式`\n### 体验优化\n- 以[终端实时态](https://example.com)为准\n### Checksums\n| File | SHA-256 |\n| a.dmg | abc123 |'
    expect(parseReleaseNoteSections(md)).toEqual([
      {heading:'主要更新', items:['执行流整合：结束后折叠','修复 终端模式']},
      {heading:'体验优化', items:['以终端实时态为准']},
    ])
    expect(formatReleaseDate('2026-12-08T04:00:00Z')).toMatch(/2026/)
    expect(formatReleaseDate('invalid')).toBe('')
  })

  it('Dock 从十二点顺时针揭开，保留细环、原透明度和完成帧', () => {
    const size = 256, src = Buffer.alloc(size * size * 4, 255)
    src.fill(0, 0, 4)
    const pixel = (buf: Buffer, x: number, y: number) => [...buf.subarray((y * size + x) * 4, (y * size + x) * 4 + 4)]
    const dim = [167,168,169,255], white = [255,255,255,255]
    const start = composeDockFrame(src,size,size,0), quarter = composeDockFrame(src,size,size,.25)
    expect(pixel(start,150,100)).toEqual(dim)
    expect(pixel(quarter,0,0)).toEqual([0,0,0,0])
    expect(pixel(quarter,150,100)).toEqual(white)
    expect(pixel(quarter,100,100)).toEqual(dim)
    expect(pixel(quarter,47,128)).toEqual(white)
    expect(pixel(quarter,44,128)).toEqual(dim)
    const full = composeDockFrame(src,size,size,1), burst = composeDockFrame(src,size,size,1,.5)
    expect(pixel(full,100,100)).toEqual(white)
    expect(pixel(full,35,128)).toEqual(dim)
    expect(pixel(burst,35,128)).toEqual(white)
    expect(pixel(burst,20,20)[0]).toBeGreaterThan(dim[0])
    expect(composeDockFrame(src,size,size,1,1).equals(src)).toBe(true)
  })

  it.each([['available','新版本 v2.0','更新'], ['downloading','更新中','45%'], ['downloaded','重启以更新','↻'], ['installing','正在重启','…'], ['error','更新失败','重试'], ['idle','','']] as const)('仅侧栏在 %s 状态提供反馈', (status,label,meta) => {
    vi.stubGlobal('navigator', {platform: 'MacIntel'})
    vi.mocked(useAppUpdater).mockReturnValue({status,version:'2.0',progress:45,justUpdated:true} as ReturnType<typeof useAppUpdater>)
    const title = renderToStaticMarkup(createElement(TitleBar,{}))
    expect(title).not.toMatch(/<button|desk-mark-overlay/)
    const bar = renderToStaticMarkup(createElement(UpdateBar))
    if (status === 'idle') { expect(bar).toBe(''); return }
    expect(bar).toContain(label); expect(bar).toContain(meta)
    expect(bar.includes('disabled')).toBe(status === 'downloading' || status === 'installing')
  })

  it('确认弹窗保留主要更新内容和取消、确认入口', () => {
    const html = renderToStaticMarkup(createElement(UpdateConfirmDialog, {open:true,currentVersion:'1.0.22',version:'1.0.23',releaseNotes:'### 新功能\n- 更新进度',onCancel:()=>{},onConfirm:()=>{}}))
    for (const text of ['发现新版本 v1.0.23','主要更新内容','更新进度','暂不更新','确定更新']) expect(html).toContain(text)
    expect(html).toContain('https://github.com/basontam/claude-remote/releases/tag/v1.0.23')
  })

  it('长日志仅展示三条不同要点，保留版本号并限制超长条目', () => {
    const long = '很长的说明'.repeat(60)
    expect(releaseHighlights(`## 新功能\n- 支持 v1.0.25。后续说明。\n- 支持 v1.0.25。\n- ${long}\n## SHA-256\n- hash\n## 修复\n- 修复按钮悬停。\n- 其他\n`))
      .toEqual(['支持 v1.0.25。', long.slice(0, 87) + '…', '修复按钮悬停。'])
    expect(releaseHighlights('## 下载\n- 安装包')).toEqual([])
  })
})
