import { common, wantConstant } from '@kit.AbilityKit';
import { fileIo as fs, fileUri, picker } from '@kit.CoreFileKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { systemShare } from '@kit.ShareKit';
import { filePreview } from '@kit.PreviewKit';
import { uniformTypeDescriptor as utd } from '@kit.ArkData';
import { BusinessError } from '@kit.BasicServicesKit';
import { Remote } from './Remote';
import { appLog } from './AppLog';

export function galleryImage(name:string):boolean {
  return /\.(png|jpe?g|gif|webp|bmp|heic|heif|dng|tiff?)$/i.test(name);
}
export function officeFile(name:string):boolean {
  return /\.(doc[xm]?|dotx?|xls[xmb]?|ppt[xm]?|od[stp])$/i.test(name);
}

interface ResolvedFileMeta {
  mime: string;
  utdType: string;
}

const EXPLICIT_MIME_MAP: Record<string, string> = {
  'html': 'text/html',
  'htm': 'text/html',
  'pdf': 'application/pdf',
  'pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'ppt': 'application/vnd.ms-powerpoint',
  'docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'doc': 'application/msword',
  'xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'xls': 'application/vnd.ms-excel',
  'csv': 'text/csv',
  'md': 'text/markdown',
  'markdown': 'text/markdown',
  'txt': 'text/plain',
  'log': 'text/plain',
  'json': 'application/json',
  'xml': 'application/xml',
  'svg': 'image/svg+xml',
  'png': 'image/png',
  'jpg': 'image/jpeg',
  'jpeg': 'image/jpeg',
  'gif': 'image/gif',
  'webp': 'image/webp',
  'bmp': 'image/bmp',
  'mp4': 'video/mp4',
  'mov': 'video/quicktime',
  'mp3': 'audio/mpeg',
  'wav': 'audio/wav',
  'm4a': 'audio/mp4',
  'zip': 'application/zip'
};

function resolveFileMeta(ext: string): ResolvedFileMeta {
  let utdType: string = utd.UniformDataType.FILE;
  if (ext) {
    try {
      const detected = utd.getUniformDataTypeByFilenameExtension('.' + ext);
      if (detected) utdType = detected;
    } catch { /* fallback below */ }
  }
  let mime = EXPLICIT_MIME_MAP[ext] || '';
  if (!mime && utdType) {
    try {
      const desc = utd.getTypeDescriptor(utdType);
      if (desc && desc.mimeTypes && desc.mimeTypes.length > 0 && desc.mimeTypes[0]) {
        mime = desc.mimeTypes[0];
      }
    } catch { /* fallback below */ }
  }
  if (!mime) mime = 'application/octet-stream';
  return { mime: mime, utdType: utdType };
}

function pruneDownloadCache(cacheRoot: string): void {
  try {
    const names = fs.listFileSync(cacheRoot);
    if (names.length <= 24) return;
    interface DirEntry { path: string; mtime: number }
    const entries: DirEntry[] = [];
    for (let i = 0; i < names.length; i++) {
      const full = cacheRoot + '/' + names[i];
      try {
        entries.push({ path: full, mtime: fs.statSync(full).mtime });
      } catch { /* ignore */ }
    }
    entries.sort((a: DirEntry, b: DirEntry) => b.mtime - a.mtime);
    for (let i = 20; i < entries.length; i++) {
      try { fs.rmdirSync(entries[i].path); } catch { /* ignore */ }
    }
  } catch { /* best effort */ }
}

async function saveDownload(context:common.UIAbilityContext,source:string,name:string):Promise<string> {
  const options = new picker.DocumentSaveOptions();
  options.pickerMode = picker.DocumentPickerMode.DOWNLOAD;
  const dirs = await new picker.DocumentViewPicker(context).save(options);
  if (!dirs.length) return '';
  const dir = new fileUri.FileUri(dirs[0]).path;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0,dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i=0; ; i++) {
    const next = i ? stem + ' (' + i + ')' + ext : name;
    const dest = dir + '/' + next;
    let fd:fs.File;
    try {
      // O_EXCL ensures a duplicate download can never replace an existing document.
      fd = fs.openSync(dest,fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY | 0o200);
    } catch (e) {
      if ((e as BusinessError).code === 13900015) continue;
      throw Error((e as Error).message);
    }
    try { await fs.copyFile(source,fd.fd); }
    catch(e) { fs.unlinkSync(dest); throw Error((e as Error).message); }
    finally { fs.closeSync(fd); }
    return '已保存到下载目录 · ' + next;
  }
  return '';
}

async function openWithHarmonyOS(
  ctx: common.UIAbilityContext,
  uri: string,
  name: string,
  meta: ResolvedFileMeta
): Promise<void> {
  const rwFlags = wantConstant.Flags.FLAG_AUTH_READ_URI_PERMISSION | wantConstant.Flags.FLAG_AUTH_WRITE_URI_PERMISSION;
  const rFlags = wantConstant.Flags.FLAG_AUTH_READ_URI_PERMISSION;

  // 1. Direct implicit jump by accurate MIME type (opens registered app or native app chooser directly).
  if (meta.mime !== 'application/octet-stream') {
    try {
      await ctx.startAbility({
        action: 'ohos.want.action.viewData',
        uri: uri,
        type: meta.mime,
        flags: rwFlags
      });
      appLog.info('FileOpen', 'Opened via viewData(rw) mime=' + meta.mime + ' name=' + name);
      return;
    } catch (e1) {
      const err1 = e1 as BusinessError;
      appLog.warn('FileOpen', 'viewData(rw) code=' + String(err1.code) + ' mime=' + meta.mime + ' msg=' + (err1.message || ''));
    }
  }

  // 2. Retry viewData letting HarmonyOS match by URI extension/UTD with read permission.
  try {
    await ctx.startAbility({
      action: 'ohos.want.action.viewData',
      uri: uri,
      flags: rFlags
    });
    appLog.info('FileOpen', 'Opened via viewData(uri-only) name=' + name);
    return;
  } catch (e2) {
    const err2 = e2 as BusinessError;
    appLog.warn('FileOpen', 'viewData(uri-only) code=' + String(err2.code) + ' msg=' + (err2.message || ''));
  }

  // 3. HarmonyOS native PreviewKit (supports HTML, PDF, Office, Images, Media with built-in "Open in other app").
  try {
    if (await filePreview.canPreview(ctx, uri)) {
      await filePreview.openPreview(ctx, { title: name, uri: uri, mimeType: meta.mime });
      appLog.info('FileOpen', 'Opened via PreviewKit mime=' + meta.mime + ' name=' + name);
      return;
    }
  } catch (e3) {
    const err3 = e3 as BusinessError;
    appLog.warn('FileOpen', 'PreviewKit code=' + String(err3.code) + ' msg=' + (err3.message || ''));
  }

  // 4. Ultimate fallback: HarmonyOS native Share / Open-with sheet (never fails with cryptic ability error).
  const data = new systemShare.SharedData({ utd: meta.utdType, uri: uri, title: name });
  await new systemShare.ShareController(data).show(ctx, {});
  appLog.info('FileOpen', 'Opened via systemShare fallback name=' + name);
}

export async function fileAction(
  remote: Remote,
  action: string,
  path: string,
  root: string,
  onProgress?: (status: string) => void
): Promise<string> {
  const ctx = remote.context;
  const name = path.split('/').pop() || '';
  if (!name || name === '.' || name === '..') throw Error('文件名无效');
  const cacheRoot = ctx.cacheDir + '/downloads';
  const local = await remote.downloadCached(path, root, cacheRoot, (sizeBytes: number, cached: boolean) => {
    if (cached) {
      onProgress?.('正在打开 ' + name + '…');
    } else {
      const sizeLabel = sizeBytes >= 1024 * 1024
        ? (sizeBytes / (1024 * 1024)).toFixed(1) + ' MB'
        : sizeBytes >= 1024
          ? String(Math.ceil(sizeBytes / 1024)) + ' KB'
          : String(sizeBytes) + ' B';
      onProgress?.('正在下载 ' + name + '（' + sizeLabel + '）…');
    }
  });
  pruneDownloadCache(cacheRoot);

  const uri = fileUri.getUriFromPath(local);
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
  const meta = resolveFileMeta(ext);

  if (action === 'download' && galleryImage(name)) {
    const library = photoAccessHelper.getPhotoAccessHelper(ctx);
    try {
      const result = await library.showAssetsCreationDialog([uri], [{ title: name.slice(0, dot), fileNameExtension: ext, photoType: photoAccessHelper.PhotoType.IMAGE }]);
      if (!result.length || !result[0]) return '';
      const dest = fs.openSync(result[0], fs.OpenMode.WRITE_ONLY);
      try { await fs.copyFile(local, dest.fd); } finally { fs.closeSync(dest); }
      return '已保存到图库';
    } finally { await library.release(); }
  }
  if (action === 'download') return await saveDownload(ctx, local, name);
  if (action === 'share') {
    const data = new systemShare.SharedData({ utd: meta.utdType, uri: uri, title: name });
    await new systemShare.ShareController(data).show(ctx, {});
    return '';
  }
  onProgress?.('正在调用系统应用打开…');
  await openWithHarmonyOS(ctx, uri, name, meta);
  return '';
}
