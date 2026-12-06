import { common } from '@kit.AbilityKit';
import { fileIo as fs, fileUri } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { renderLatexToSvg, latexToFallbackText } from '../desktop/mathRenderer';

export interface RenderedMath {
  uri: string;
  widthVp: number;
  heightVp: number;
  fallback: string;
}

const MAX_MEMORY_ENTRIES: number = 256;
const memoryCache: Map<string, RenderedMath> = new Map();
const textEncoder: util.TextEncoder = new util.TextEncoder();
let mathCacheDirReady: string = '';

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

    const dir = ensureMathDir(ctx);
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

    const scale = display ? 1.18 : 1.06;
    const widthVp = Math.max(display ? 16 : 8, Math.round(result.widthEm * sizeBucket * scale * 10) / 10);
    const heightVp = Math.max(display ? Math.round(sizeBucket * 1.2) : Math.round(sizeBucket * 0.92), Math.round(result.heightEm * sizeBucket * scale * 10) / 10);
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
