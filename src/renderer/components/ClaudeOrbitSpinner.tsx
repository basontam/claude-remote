import React, { useEffect, useRef } from 'react'

interface Props {
  size?: number
  color?: string
  className?: string
  label?: string
}

interface DotSample {
  cx: number
  cy: number
  r: number
  opacity: number
  z: number
}

const PERIOD_MS = 2600
const TWO_PI = Math.PI * 2
const THIRD_TURN = TWO_PI / 3

/**
 * Compute 3D-projected tumbling orbital positions for Claude's 3-dot brand loader.
 * Smooth seamless loop over phase p in [0, 1): dots orbit, precess across tilted planes,
 * and scale smoothly by depth z so foreground/mid/background sizes morph organically.
 */
export function sampleClaudeOrbitDots(phase: number, size: number): DotSample[] {
  const p = ((phase % 1) + 1) % 1
  const center = size * 0.5
  const orbitR = size * 0.31
  const baseR = size * 0.135
  const tx = 0.68 + 0.42 * Math.sin(TWO_PI * p)
  const ty = 0.52 * Math.cos(TWO_PI * p)
  const tz = TWO_PI * p
  const cosTx = Math.cos(tx)
  const sinTx = Math.sin(tx)
  const cosTy = Math.cos(ty)
  const sinTy = Math.sin(ty)
  const cosTz = Math.cos(tz)
  const sinTz = Math.sin(tz)

  const out: DotSample[] = []
  for (let i = 0; i < 3; i++) {
    const a = TWO_PI * p + i * THIRD_TURN
    const breathe = 1 - 0.14 * Math.sin(TWO_PI * 2 * p + i * THIRD_TURN)
    const x0 = breathe * Math.cos(a)
    const y0 = breathe * Math.sin(a)

    const y1 = y0 * cosTx
    const z1 = y0 * sinTx

    const x2 = x0 * cosTy + z1 * sinTy
    const z2 = -x0 * sinTy + z1 * cosTy

    const rx = x2 * cosTz - y1 * sinTz
    const ry = x2 * sinTz + y1 * cosTz

    const persp = 1 / (1 - z2 * 0.22)
    const depth01 = (z2 + 1) * 0.5
    out.push({
      cx: center + rx * orbitR * persp,
      cy: center + ry * orbitR * persp,
      r: baseR * (0.62 + 0.54 * depth01),
      opacity: 0.72 + 0.28 * depth01,
      z: z2,
    })
  }
  out.sort((a, b) => a.z - b.z)
  return out
}

// Single shared requestAnimationFrame ticker for all mounted spinners.
let rafId = 0
let startEpoch = 0
const listeners = new Set<(phase: number) => void>()

function tick(now: number) {
  if (!startEpoch) startEpoch = now
  const phase = ((now - startEpoch) % PERIOD_MS) / PERIOD_MS
  for (const fn of listeners) fn(phase)
  if (listeners.size > 0) {
    rafId = window.requestAnimationFrame(tick)
  } else {
    rafId = 0
  }
}

function subscribeOrbit(listener: (phase: number) => void): () => void {
  listeners.add(listener)
  if (!rafId && typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    rafId = window.requestAnimationFrame(tick)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && rafId) {
      window.cancelAnimationFrame(rafId)
      rafId = 0
    }
  }
}

export default function ClaudeOrbitSpinner({
  size = 18,
  color = '#D97757',
  className,
  label,
}: Props) {
  const c0 = useRef<SVGCircleElement>(null)
  const c1 = useRef<SVGCircleElement>(null)
  const c2 = useRef<SVGCircleElement>(null)

  useEffect(() => {
    const apply = (phase: number) => {
      const dots = sampleClaudeOrbitDots(phase, size)
      const nodes = [c0.current, c1.current, c2.current]
      for (let i = 0; i < 3; i++) {
        const el = nodes[i]
        const d = dots[i]
        if (!el || !d) continue
        el.setAttribute('cx', d.cx.toFixed(2))
        el.setAttribute('cy', d.cy.toFixed(2))
        el.setAttribute('r', d.r.toFixed(2))
        el.setAttribute('opacity', d.opacity.toFixed(3))
      }
    }
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduced) {
      apply(0.28)
      return
    }
    apply(0.28)
    return subscribeOrbit(apply)
  }, [size])

  const initial = sampleClaudeOrbitDots(0.28, size)
  return (
    <svg
      className={className ? `claude-orbit-spinner ${className}` : 'claude-orbit-spinner'}
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      fill="none"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      <circle ref={c0} cx={initial[0].cx} cy={initial[0].cy} r={initial[0].r} fill={color} opacity={initial[0].opacity} />
      <circle ref={c1} cx={initial[1].cx} cy={initial[1].cy} r={initial[1].r} fill={color} opacity={initial[1].opacity} />
      <circle ref={c2} cx={initial[2].cx} cy={initial[2].cy} r={initial[2].r} fill={color} opacity={initial[2].opacity} />
    </svg>
  )
}
