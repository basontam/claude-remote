import { expect, it } from 'vitest'
import { windowsClipboardPath } from '../src/renderer/utils/windowsClipboardPath'

it('识别完整盘符、UNC 和长路径，仅为上传去掉外层引号', () => {
  for (const path of [
    'C:\\QA\\资料 一.txt', 'D:/资料/无扩展名',
    '\\\\server\\share\\x.txt', '\\\\?\\D:\\QA\\x.txt', '\\\\?\\UNC\\server\\share\\x.txt',
  ]) {
    expect(windowsClipboardPath(path)).toBe(path)
    expect(windowsClipboardPath('  "' + path + '"  ')).toBe(path)
  }
})

it('普通文本、多个项目、相对路径和多行内容不触发选择', () => {
  for (const text of [
    '请核对 D:/QA/a.txt', '  保留  空格  ', 'D:relative.txt', '/workspace/a.txt',
    '"D:/a.txt" "D:/b.txt"', 'D:/a.txt\n第二行', 'D:/a.txt\n', 'D:/目录/',
    '\\\\server\\share', 'D:/a|more', 'cmd /c type D:/a.txt',
  ]) expect(windowsClipboardPath(text)).toBeUndefined()
})
