import React from 'react'

export interface AntigravityDotSpec {
  cx: number
  cy: number
  r: number
  opacity: number
}

export const ANTIGRAVITY_DOTS: readonly AntigravityDotSpec[] = [
  { cx: 8, cy: 3.2, r: 1.65, opacity: 1 },
  { cx: 12.8, cy: 8, r: 1.65, opacity: 0.78 },
  { cx: 8, cy: 12.8, r: 1.65, opacity: 0.56 },
  { cx: 3.2, cy: 8, r: 1.65, opacity: 0.34 },
]

interface Props {
  size?: number
  className?: string
  label?: string
}

export default function AntigravityWorkingSpinner({
  size = 14,
  className,
  label,
}: Props) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      role={label ? 'status' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={className ? `agy-dots-spinner ${className}` : 'agy-dots-spinner'}
    >
      {ANTIGRAVITY_DOTS.map((dot, idx) => (
        <circle
          key={idx}
          cx={dot.cx}
          cy={dot.cy}
          r={dot.r}
          fill="currentColor"
          opacity={dot.opacity}
        />
      ))}
    </svg>
  )
}
