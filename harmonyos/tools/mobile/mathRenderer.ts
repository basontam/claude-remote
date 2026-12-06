import { mathjax } from 'mathjax-full/js/mathjax.js'
import { TeX } from 'mathjax-full/js/input/tex.js'
import { SVG } from 'mathjax-full/js/output/svg.js'
import { liteAdaptor } from 'mathjax-full/js/adaptors/liteAdaptor.js'
import { RegisterHTMLHandler } from 'mathjax-full/js/handlers/html.js'
import { AllPackages } from 'mathjax-full/js/input/tex/AllPackages.js'

export interface MathSvgResult {
  svg: string
  widthEm: number
  heightEm: number
  depthEm: number
  fallback: string
}

let cachedDoc: ReturnType<typeof mathjax.document> | null = null
let cachedAdaptor: ReturnType<typeof liteAdaptor> | null = null

function ensureMathJax(): { doc: ReturnType<typeof mathjax.document>; adaptor: ReturnType<typeof liteAdaptor> } {
  if (!cachedDoc || !cachedAdaptor) {
    cachedAdaptor = liteAdaptor()
    RegisterHTMLHandler(cachedAdaptor)
    const tex = new TeX({
      packages: AllPackages,
      formatError: (_jax: unknown, err: Error) => {
        throw err
      },
    })
    const svg = new SVG({ fontCache: 'none' })
    cachedDoc = mathjax.document('', { InputJax: tex, OutputJax: svg })
  }
  return { doc: cachedDoc, adaptor: cachedAdaptor }
}

const SUPERSCRIPTS: Record<string, string> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
  '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', 'n': 'ⁿ', 'i': 'ⁱ', '.': '·',
}

const SUBSCRIPTS: Record<string, string> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
  '+': '₊', '-': '₋', '=': '₌', '(': '₍', ')': '₎', 'n': 'ₙ', 'i': 'ᵢ', 'k': 'ₖ',
}

const SIMPLE_SYMBOLS: [RegExp, string][] = [
  [/\\infty\b/g, '∞'], [/\\pi\b/g, 'π'], [/\\zeta\b/g, 'ζ'], [/\\xi\b/g, 'ξ'],
  [/\\Gamma\b/g, 'Γ'], [/\\Delta\b/g, 'Δ'], [/\\Sigma\b/g, 'Σ'], [/\\Omega\b/g, 'Ω'],
  [/\\alpha\b/g, 'α'], [/\\beta\b/g, 'β'], [/\\gamma\b/g, 'γ'], [/\\delta\b/g, 'δ'],
  [/\\epsilon\b|\\varepsilon\b/g, 'ε'], [/\\theta\b/g, 'θ'], [/\\lambda\b/g, 'λ'],
  [/\\mu\b/g, 'μ'], [/\\rho\b/g, 'ρ'], [/\\sigma\b/g, 'σ'], [/\\tau\b/g, 'τ'],
  [/\\phi\b|\\varphi\b/g, 'φ'], [/\\psi\b/g, 'ψ'], [/\\omega\b/g, 'ω'],
  [/\\sum\b/g, '∑'], [/\\prod\b/g, '∏'], [/\\int\b/g, '∫'], [/\\partial\b/g, '∂'],
  [/\\nabla\b/g, '∇'], [/\\pm\b/g, '±'], [/\\times\b/g, '×'], [/\\cdot\b/g, '·'],
  [/\\div\b/g, '÷'], [/\\le\b|\\leq\b/g, '≤'], [/\\ge\b|\\geq\b/g, '≥'],
  [/\\neq\b|\\ne\b/g, '≠'], [/\\approx\b/g, '≈'], [/\\equiv\b/g, '≡'],
  [/\\to\b|\\rightarrow\b/g, '→'], [/\\Rightarrow\b/g, '⇒'], [/\\iff\b/g, '⇔'],
  [/\\in\b/g, '∈'], [/\\forall\b/g, '∀'], [/\\exists\b/g, '∃'], [/\\Re\b/g, 'Re'], [/\\Im\b/g, 'Im'],
  [/\\left|\\right|\\quad|\\qquad|\\,|\\;|\\:|\\!/g, ' '],
]

export function latexToFallbackText(tex: string): string {
  let s = (tex || '').trim()
  for (const [re, rep] of SIMPLE_SYMBOLS) s = s.replace(re, rep)
  s = s.replace(/\\(?:text|mathrm|operatorname|mathbf|mathit|mathbb)\{([^{}]*)\}/g, '$1')
  s = s.replace(/\\frac\{([^{}]+)\}\{([^{}]+)\}/g, '($1)/($2)')
  s = s.replace(/\^\{([^{}]+)\}/g, (_m, g: string) => [...g].every(c => c in SUPERSCRIPTS) ? [...g].map(c => SUPERSCRIPTS[c]).join('') : '^(' + g + ')')
  s = s.replace(/\^([0-9ni])/g, (_m, c: string) => SUPERSCRIPTS[c] || '^' + c)
  s = s.replace(/_\{([^{}]+)\}/g, (_m, g: string) => [...g].every(c => c in SUBSCRIPTS) ? [...g].map(c => SUBSCRIPTS[c]).join('') : '_' + g)
  s = s.replace(/_([0-9nik])/g, (_m, c: string) => SUBSCRIPTS[c] || '_' + c)
  return s.replace(/[{}]/g, '').replace(/\s+/g, ' ').trim() || tex
}

/**
 * 将 LaTeX 公式编译为纯 SVG 1.1 矢量图（无 <use>、无 ex 单位、无负 viewBox 起点、无 currentColor），
 * 确保在鸿蒙 ArkUI Image / ImageSpan 上零依赖、清晰锐利渲染。
 */
export function renderLatexToSvg(tex: string, display: boolean, color: string): MathSvgResult {
  const cleanTex = (tex || '').trim()
  const fallback = latexToFallbackText(cleanTex)
  if (!cleanTex) {
    return { svg: '', widthEm: 0, heightEm: 0, depthEm: 0, fallback }
  }
  try {
    const { doc, adaptor } = ensureMathJax()
    const node = doc.convert(cleanTex, { display })
    const rawHtml = adaptor.innerHTML(node)
    const svgMatch = /<svg\b([^>]*)>([\s\S]*?)<\/svg>/i.exec(rawHtml)
    if (!svgMatch) {
      return { svg: '', widthEm: 0, heightEm: 0, depthEm: 0, fallback }
    }
    const attrs = svgMatch[1]
    let inner = svgMatch[2]
    const vbMatch = /viewBox="([^"]+)"/i.exec(attrs)
    if (!vbMatch) {
      return { svg: '', widthEm: 0, heightEm: 0, depthEm: 0, fallback }
    }
    const parts = vbMatch[1].trim().split(/[\s,]+/).map(Number)
    if (parts.length !== 4 || parts.some(v => !Number.isFinite(v)) || parts[2] <= 0 || parts[3] <= 0) {
      return { svg: '', widthEm: 0, heightEm: 0, depthEm: 0, fallback }
    }
    const [minX, minY, vbW, vbH] = parts
    const padX = Math.max(40, Math.round(vbW * 0.015))
    const padY = 60
    const outW = vbW + padX * 2
    const outH = vbH + padY * 2

    const vaMatch = /vertical-align:\s*([+-]?[\d.]+)ex/i.exec(attrs)
    const depthEm = vaMatch ? -Number(vaMatch[1]) * 0.442 : 0

    // Replace root stroke="currentColor" fill="currentColor" stroke-width="0" with stroke="none"
    // so SVG 1.1 renderers never draw unintended 1px hairlines.
    inner = inner
      .replace(/stroke="currentColor"\s+fill="currentColor"\s+stroke-width="0"/g, `stroke="none" fill="${color}"`)
      .replace(/fill="currentColor"/g, `fill="${color}"`)
      .replace(/stroke="currentColor"/g, `stroke="${color}"`)
      .replace(/currentColor/g, color)

    // Normalize viewBox to non-negative origin (0 0 outW outH) and pure numeric pixel dimensions.
    const pxW = Math.max(4, Math.round(outW / 8))
    const pxH = Math.max(4, Math.round(outH / 8))
    const shiftX = Math.round((padX - minX) * 100) / 100
    const shiftY = Math.round((padY - minY) * 100) / 100
    const cleanSvg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${pxW}" height="${pxH}" viewBox="0 0 ${Math.round(outW * 100) / 100} ${Math.round(outH * 100) / 100}">` +
      `<g transform="translate(${shiftX},${shiftY})">${inner}</g></svg>`

    return {
      svg: cleanSvg,
      widthEm: outW / 1000,
      heightEm: outH / 1000,
      depthEm,
      fallback,
    }
  } catch {
    return { svg: '', widthEm: 0, heightEm: 0, depthEm: 0, fallback }
  }
}
