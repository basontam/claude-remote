import { describe, expect, it } from 'vitest'
import { freeBallLayout } from '../src/shared/ballLayout'

describe('悬浮球的屏幕坐标', () => {
  for (const size of [64, 96, 128]) {
    it(`${size} 像素球在左侧副屏展开、刷新和收起时保持原位`, () => {
      const area = { x: -1536, y: -240, width: 1536, height: 864 }
      for (const anchor of [{x:-1512,y:-220}, {x:-160,y:462}]) {
        const closed = freeBallLayout(anchor, size, area, null, true)
        for (const panel of [{w:320,h:287}, {w:320,h:470}, {w:294,h:185}, null]) {
          const { bounds, ball, region, panelLeft } = freeBallLayout(anchor, size, area, panel, true)
          expect(bounds).toEqual(closed.bounds)
          expect(ball).toEqual(closed.ball)
          expect([bounds.x + ball.x, bounds.y + ball.y]).toEqual([anchor.x, anchor.y])
          if (panel) {
            expect(region.width).toBe(panel.w)
            expect(region.height).toBe(panel.h)
            expect(region.y).toBeGreaterThanOrEqual(0)
            expect(region.y + region.height).toBeLessThanOrEqual(bounds.height)
            expect(panelLeft ? ball.x - region.x - region.width : region.x - ball.x - ball.width).toBe(8)
          }
        }
      }
    })
  }
})
