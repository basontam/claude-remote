import React, { useEffect, useId, useRef, useState } from 'react'

const TWO_PI = Math.PI * 2

/**
 * 计算 iOS 主屏更新动效中「剩余未完成暗色扇区」的 SVG 路径：
 * 进度从 12 点钟方向起按顺时针揭示（[0, p·2π] 透出原图标，[p·2π, 2π] 为暗色遮罩扇区）。
 */
export function iosRemainingSectorPath(progress: number, cx = 50, cy = 50, r = 25.5): string {
  const clamped = Math.max(0, Math.min(1, progress))
  if (clamped >= 0.999) return ''
  if (clamped <= 0.001) {
    return `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx - 0.01} ${cy - r} Z`
  }
  const theta = clamped * TWO_PI
  const x1 = cx + r * Math.sin(theta)
  const y1 = cy - r * Math.cos(theta)
  const x2 = cx
  const y2 = cy - r
  const largeArc = 1 - clamped > 0.5 ? 1 : 0
  return `M ${cx} ${cy} L ${x1.toFixed(3)} ${y1.toFixed(3)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(3)} ${y2.toFixed(3)} Z`
}

interface Props {
  progress: number
  installing?: boolean
}

export default function AppIconUpdateOverlay({ progress, installing = false }: Props) {
  const uid = useId().replace(/:/g, '')
  const clipId = `app-icon-squircle-${uid}`
  const holeMaskId = `app-icon-hole-${uid}`
  const target = installing ? 1 : Math.max(0, Math.min(1, progress / 100))
  const [shown, setShown] = useState(target)
  const shownRef = useRef(target)
  shownRef.current = shown

  // 对下载百分比做轻量平滑插值，让 12 点钟顺时针扇形推进像 iOS 一样连贯丝滑
  useEffect(() => {
    if (typeof requestAnimationFrame !== 'function') {
      setShown(target)
      return
    }
    if (Math.abs(target - shownRef.current) < 0.002) {
      setShown(target)
      return
    }
    let raf = 0
    const step = () => {
      const cur = shownRef.current
      const diff = target - cur
      if (Math.abs(diff) <= 0.003) {
        shownRef.current = target
        setShown(target)
        return
      }
      const next = cur + diff * 0.24
      shownRef.current = next
      setShown(next)
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [target])

  const sectorPath = iosRemainingSectorPath(shown, 50, 50, 25.5)
  const waiting = !installing && shown <= 0.005

  return (
    <svg
      className="desk-mark-overlay"
      data-installing={installing ? 'true' : undefined}
      data-waiting={waiting ? 'true' : undefined}
      viewBox="0 0 100 100"
      aria-hidden="true"
    >
      <defs>
        <clipPath id={clipId}>
          <rect x="9.8" y="9.8" width="80.4" height="80.4" rx="18.1" />
        </clipPath>
        <mask id={holeMaskId}>
          <rect x="0" y="0" width="100" height="100" fill="#ffffff" />
          <circle cx="50" cy="50" r="31" fill="#000000" />
        </mask>
      </defs>
      <g clipPath={`url(#${clipId})`}>
        {/* 圆环外侧整体暗化，对齐 iOS 更新时的图标底罩 */}
        <rect x="0" y="0" width="100" height="100" fill="rgba(0,0,0,0.48)" mask={`url(#${holeMaskId})`} />
        {/* 圆内 12 点钟起顺时针扇形揭示（剩余未下载部分保持暗色） */}
        {sectorPath && <path d={sectorPath} fill="rgba(0,0,0,0.56)" />}
        {/* 居中白色外环 */}
        <circle
          className="desk-mark-ring"
          cx="50"
          cy="50"
          r="30.5"
          fill="none"
          stroke={waiting ? 'rgba(255,255,255,0.35)' : 'rgba(255,255,255,0.92)'}
          strokeWidth="4.2"
        />
        {/* 刚点击更新、首个字节尚未到达时先旋转等待弧线 */}
        {waiting && (
          <circle
            className="desk-mark-wait-arc"
            cx="50"
            cy="50"
            r="30.5"
            fill="none"
            stroke="rgba(255,255,255,0.95)"
            strokeWidth="4.2"
            strokeLinecap="round"
            strokeDasharray="48 144"
          />
        )}
      </g>
    </svg>
  )
}
