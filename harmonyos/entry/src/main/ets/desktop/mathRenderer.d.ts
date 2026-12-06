export interface MathSvgResult {
  svg: string;
  widthEm: number;
  heightEm: number;
  depthEm: number;
  fallback: string;
}
export function latexToFallbackText(tex: string): string;
export function renderLatexToSvg(tex: string, display: boolean, color: string): MathSvgResult;
