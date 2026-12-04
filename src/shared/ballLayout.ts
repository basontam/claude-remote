export const quotaPanelSize = { width: 320, maxHeight: 470 } as const

type Point = { x: number; y: number }
type Rect = Point & { width: number; height: number }
type Panel = { w: number; h: number }

const clamp = (n: number, low: number, high: number) => Math.round(Math.max(low, Math.min(n, high)))

/** 桌面坐标只记录球的位置。Windows 为面板预留固定窗口，悬停只改变可见和可点击的区域。 */
export function freeBallLayout(anchor: Point, size: number, area: Rect, panel: Panel | null, reservePanel: boolean) {
  const x = clamp(anchor.x, area.x, area.x + area.width - size)
  const y = clamp(anchor.y, area.y, area.y + area.height - size)
  const leftSpace = x - area.x
  const rightSpace = area.x + area.width - x - size
  const reserveWidth = reservePanel ? quotaPanelSize.width : panel?.w ?? 0
  const panelLeft = rightSpace < reserveWidth + 8 && leftSpace > rightSpace
  const side = Math.min(panelLeft ? leftSpace : rightSpace, reserveWidth ? reserveWidth + 8 : 0)
  const height = Math.min(area.height, Math.max(size, reservePanel ? quotaPanelSize.maxHeight : panel?.h ?? 0))
  const bounds = { x: panelLeft ? x - side : x, y: clamp(y + (size-height)/2, area.y, area.y+area.height-height),
    width: side + size, height }
  const ball = { x: x - bounds.x, y: y - bounds.y, width: size, height: size }
  const width = Math.max(0, Math.min(panel?.w ?? 0, side - 8))
  const h = Math.min(panel?.h ?? 0, height)
  const region = { x: panelLeft ? ball.x - 8 - width : ball.x + size + 8,
    y: clamp(ball.y + (size-h)/2, 0, height-h), width, height: h }
  return { bounds, ball, region, panelLeft }
}
