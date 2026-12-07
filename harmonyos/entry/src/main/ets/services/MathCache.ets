import { common } from '@kit.AbilityKit';
import { fileIo as fs, fileUri } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { webview } from '@kit.ArkWeb';
import { renderLatexToSvg, latexToFallbackText } from '../desktop/mathRenderer';

export interface RenderedMath {
  uri: string;
  widthVp: number;
  heightVp: number;
  fallback: string;
}

interface RasterJob {
  id: string;
  cacheKey: string;
  pngPath: string;
  svg: string;
  widthVp: number;
  heightVp: number;
  widthPx: number;
  heightPx: number;
  fallback: string;
}

const MAX_MEMORY_ENTRIES: number = 256;
const memoryCache: Map<string, RenderedMath> = new Map();
const textEncoder: util.TextEncoder = new util.TextEncoder();
const base64Helper: util.Base64Helper = new util.Base64Helper();
let mathCacheDirReady: string = '';

let rasterCtrl: webview.WebviewController | undefined = undefined;
let rasterPageReady: boolean = false;
let rasterSeq: number = 0;
let rasterActive: RasterJob | undefined = undefined;
const rasterQueue: RasterJob[] = [];
const rasterQueuedKeys: Set<string> = new Set();

function hashMathKey(key: string): string {
  let h1 = 2166136261;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 16777619);
    h2 ^= (c + i);
    h2 = Math.imul(h2, 2246822519);
  }
  return (h1 >>> 0).toString(16) + '-' + (h2 >>> 0).toString(16);
}

function ensureMathDir(ctx: common.Context): string {
  const dir = ctx.cacheDir + '/math-svg';
  if (mathCacheDirReady === dir) return dir;
  try { fs.mkdirSync(dir); } catch { /* already exists */ }
  mathCacheDirReady = dir;
  return dir;
}

function bumpMathRasterVersion(): void {
  const cur = (AppStorage.get<number>('mathRasterVersion') ?? 0) + 1;
  AppStorage.setOrCreate('mathRasterVersion', cur);
}

function pumpRasterQueue(): void {
  if (!rasterPageReady || !rasterCtrl || rasterActive || rasterQueue.length === 0) return;
  const next = rasterQueue.shift();
  if (!next) return;
  rasterActive = next;
  const script = 'window.rasterizeMathSvg && window.rasterizeMathSvg(' +
    JSON.stringify(next.id) + ',' +
    JSON.stringify(next.svg) + ',' +
    String(next.widthPx) + ',' +
    String(next.heightPx) + ');';
  try {
    void rasterCtrl.runJavaScript(script).catch(() => {
      if (rasterActive && rasterActive.id === next.id) {
        rasterQueuedKeys.delete(next.cacheKey);
        rasterActive = undefined;
        pumpRasterQueue();
      }
    });
  } catch {
    if (rasterActive && rasterActive.id === next.id) {
      rasterQueuedKeys.delete(next.cacheKey);
      rasterActive = undefined;
      pumpRasterQueue();
    }
  }
}

export function attachMathRasterizer(ctrl: webview.WebviewController): void {
  rasterCtrl = ctrl;
  rasterPageReady = true;
  pumpRasterQueue();
}

export function detachMathRasterizer(): void {
  rasterPageReady = false;
  rasterCtrl = undefined;
  rasterActive = undefined;
  rasterQueuedKeys.clear();
  rasterQueue.length = 0;
}

export function handleMathRasterConsole(msg: string): boolean {
  const prefix = '__MATH_PNG_READY__:';
  if (!msg.startsWith(prefix)) return false;
  const id = msg.slice(prefix.length).trim();
  const job = rasterActive;
  if (!job || job.id !== id || !rasterCtrl) {
    rasterActive = undefined;
    pumpRasterQueue();
    return true;
  }
  const fetchJs = '(function(){var k=' + JSON.stringify(id) + ';var v=window.__mathResults&&window.__mathResults[k];if(window.__mathResults)delete window.__mathResults[k];return v||"";})()';
  void rasterCtrl.runJavaScript(fetchJs).then((raw: string) => {
    try {
      const b64 = (JSON.parse(raw) as string) || '';
      if (b64.length > 32) {
        const bytes = base64Helper.decodeSync(b64);
        const fd = fs.openSync(job.pngPath, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
        try {
          fs.writeSync(fd.fd, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
        } finally {
          fs.closeSync(fd);
        }
        cachePut(job.cacheKey, {
          uri: fileUri.getUriFromPath(job.pngPath),
          widthVp: job.widthVp,
          heightVp: job.heightVp,
          fallback: job.fallback
        });
        bumpMathRasterVersion();
      }
    } catch { /* keep SVG fallback */ }
  }).catch(() => { /* ignore */ }).finally(() => {
    rasterQueuedKeys.delete(job.cacheKey);
    if (rasterActive && rasterActive.id === job.id) {
      rasterActive = undefined;
    }
    pumpRasterQueue();
  });
  return true;
}

function enqueueSvgTextRasterize(
  cacheKey: string,
  pngPath: string,
  svg: string,
  widthVp: number,
  heightVp: number,
  fallback: string
): void {
  if (rasterQueuedKeys.has(cacheKey)) return;
  rasterQueuedKeys.add(cacheKey);
  const scale = Math.min(3, 3600 / Math.max(1, widthVp, heightVp), Math.sqrt(3200000 / Math.max(1, widthVp * heightVp)));
  const widthPx = Math.max(8, Math.ceil(widthVp * scale));
  const heightPx = Math.max(8, Math.ceil(heightVp * scale));
  // Ensure CJK system font fallback on MathJax <text> nodes so Chinese labels inside equations render crisply.
  const styledSvg = svg.replace(/font-family="serif"/g, 'font-family="HarmonyOS Sans SC, Noto Sans CJK SC, sans-serif, serif"');
  rasterSeq += 1;
  rasterQueue.push({
    id: 'm' + String(rasterSeq),
    cacheKey: cacheKey,
    pngPath: pngPath,
    svg: styledSvg,
    widthVp: widthVp,
    heightVp: heightVp,
    widthPx: widthPx,
    heightPx: heightPx,
    fallback: fallback
  });
  pumpRasterQueue();
}

export function renderMathForArkUI(
  ctx: common.Context | undefined,
  tex: string,
  display: boolean,
  fontSize: number,
  darkMode: boolean
): RenderedMath {
  const clean = (tex || '').trim();
  if (!clean) {
    return { uri: '', widthVp: 0, heightVp: 0, fallback: '' };
  }
  const color = darkMode ? '#F0F0F0' : '#1A1A1A';
  const sizeBucket = Math.round(fontSize * 2) / 2;
  const cacheKey = (display ? 'D:' : 'I:') + (darkMode ? '1:' : '0:') + String(sizeBucket) + ':' + clean;
  const hit = memoryCache.get(cacheKey);
  if (hit) return hit;

  const fallback = latexToFallbackText(clean);
  if (!ctx) {
    return { uri: '', widthVp: 0, heightVp: 0, fallback: fallback };
  }

  try {
    const result = renderLatexToSvg(clean, display, color);
    if (!result.svg || result.widthEm <= 0 || result.heightEm <= 0) {
      const fb: RenderedMath = { uri: '', widthVp: 0, heightVp: 0, fallback: result.fallback || fallback };
      cachePut(cacheKey, fb);
      return fb;
    }

    const scale = display ? 1.18 : 1.06;
    const widthVp = Math.max(display ? 16 : 8, Math.round(result.widthEm * sizeBucket * scale * 10) / 10);
    const heightVp = Math.max(display ? Math.round(sizeBucket * 1.2) : Math.round(sizeBucket * 0.92), Math.round(result.heightEm * sizeBucket * scale * 10) / 10);

    const dir = ensureMathDir(ctx);
    const hasSvgText = /<text\b/i.test(result.svg);
    if (hasSvgText) {
      const pngHash = hashMathKey((display ? 'DP:' : 'IP:') + color + ':' + String(sizeBucket) + ':' + clean);
      const pngPath = dir + '/mp-' + pngHash + '.png';
      let pngExists = false;
      try {
        const st = fs.statSync(pngPath);
        pngExists = st.size > 0;
      } catch { /* not rasterized yet */ }
      if (pngExists) {
        const pngEntry: RenderedMath = {
          uri: fileUri.getUriFromPath(pngPath),
          widthVp: widthVp,
          heightVp: heightVp,
          fallback: result.fallback || fallback
        };
        cachePut(cacheKey, pngEntry);
        return pngEntry;
      }
      // Write SVG immediately for instant layout, then rasterize via shared ArkWeb Canvas so <text> CJK glyphs render!
      const svgHash = hashMathKey((display ? 'D:' : 'I:') + color + ':' + clean);
      const svgPath = dir + '/m-' + svgHash + '.svg';
      let svgExists = false;
      try { svgExists = fs.statSync(svgPath).size > 0; } catch { /* not written yet */ }
      if (!svgExists) {
        const encoded = textEncoder.encodeInto(result.svg);
        const fd = fs.openSync(svgPath, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
        try {
          fs.writeSync(fd.fd, encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength));
        } finally {
          fs.closeSync(fd);
        }
      }
      enqueueSvgTextRasterize(cacheKey, pngPath, result.svg, widthVp, heightVp, result.fallback || fallback);
      const pendingEntry: RenderedMath = {
        uri: fileUri.getUriFromPath(svgPath),
        widthVp: widthVp,
        heightVp: heightVp,
        fallback: result.fallback || fallback
      };
      cachePut(cacheKey, pendingEntry);
      return pendingEntry;
    }

    const svgHash = hashMathKey((display ? 'D:' : 'I:') + color + ':' + clean);
    const filePath = dir + '/m-' + svgHash + '.svg';
    let exists = false;
    try {
      const st = fs.statSync(filePath);
      exists = st.size > 0;
    } catch { /* not written yet */ }

    if (!exists) {
      const encoded = textEncoder.encodeInto(result.svg);
      const fd = fs.openSync(filePath, fs.OpenMode.CREATE | fs.OpenMode.TRUNC | fs.OpenMode.WRITE_ONLY);
      try {
        fs.writeSync(fd.fd, encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength));
      } finally {
        fs.closeSync(fd);
      }
    }

    const entry: RenderedMath = {
      uri: fileUri.getUriFromPath(filePath),
      widthVp: widthVp,
      heightVp: heightVp,
      fallback: result.fallback || fallback
    };
    cachePut(cacheKey, entry);
    return entry;
  } catch {
    return { uri: '', widthVp: 0, heightVp: 0, fallback: fallback };
  }
}

function cachePut(key: string, val: RenderedMath): void {
  if (memoryCache.size >= MAX_MEMORY_ENTRIES) {
    for (const oldest of memoryCache.keys()) {
      memoryCache.delete(oldest);
      break;
    }
  }
  memoryCache.set(key, val);
}
