import { describe, expect, it } from 'vitest'
import { formatAntigravityUsage, formatCodexUsage } from '../src/main/quotas'

it('按 Codex 回传周期标注每个剩余额度',()=>{
  expect(formatCodexUsage({primary:{windowDurationMins:10080,usedPercent:7}})).toBe('7 天 93%')
  expect(formatCodexUsage({primary:{windowDurationMins:300,usedPercent:0},secondary:{windowDurationMins:10080,usedPercent:100}})).toBe('5 小时 100% / 7 天 0%')
  expect(formatCodexUsage({primary:{usedPercent:50}})).toBe('周期未回传 50%')
})

describe('Antigravity 悬停额度',()=>{
  it('分别显示各模型组的五小时和每周剩余额度',()=>{
    const output=[
      'Gemini Models\tWeekly Limit Remaining\t90%\t2026-12-03T12:11:00Z',
      'Gemini Models\tFive Hour Limit Remaining\t100%\t2026-11-30T11:29:40Z',
      'Claude and GPT models\tFive Hour Limit Remaining\t0%\t2026-11-30T11:29:40Z',
    ].join('\n')
    expect(formatAntigravityUsage(output)).toBe('Gemini · 5 小时 100% / 本周 90%\nClaude / GPT · 5 小时 0%')
  })
  it('登录提示和下载进度不计入账户额度',()=>{
    expect(formatAntigravityUsage('Download 100%\n请登录')).toBe('当前客户端未返回额度百分比')
  })
})
