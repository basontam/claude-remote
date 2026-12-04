import { common, wantConstant } from '@kit.AbilityKit';
import { fileIo as fs, fileUri, picker } from '@kit.CoreFileKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { systemShare } from '@kit.ShareKit';
import { uniformTypeDescriptor as utd } from '@kit.ArkData';
import { util } from '@kit.ArkTS';
import { BusinessError } from '@kit.BasicServicesKit';
import { Remote } from './Remote';

export function galleryImage(name:string):boolean {
  return /\.(png|jpe?g|gif|webp|bmp|heic|heif|dng|tiff?)$/i.test(name);
}
export function officeFile(name:string):boolean {
  return /\.(doc[xm]?|dotx?|xls[xmb]?|ppt[xm]?|od[stp])$/i.test(name);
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
export async function fileAction(remote:Remote,action:string,path:string,root:string):Promise<string> {
  const ctx = remote.context;
  const name = path.split('/').pop() || '';
  if (!name || name === '.' || name === '..') throw Error('文件名无效');
  const dir = ctx.cacheDir + '/export-' + util.generateRandomUUID();
  const local = dir + '/' + name;
  fs.mkdirSync(dir);
  let keep = false;
  try {
    await remote.download(path,root,local);
    const uri = fileUri.getUriFromPath(local);
    const dot = name.lastIndexOf('.');
    const ext = dot >= 0 ? name.slice(dot+1).toLowerCase() : '';
    const type = ext ? utd.getUniformDataTypeByFilenameExtension('.' + ext) : utd.UniformDataType.FILE;
    if (action === 'download' && galleryImage(name)) {
      const library = photoAccessHelper.getPhotoAccessHelper(ctx);
      try {
        const result = await library.showAssetsCreationDialog([uri],[{title:name.slice(0,dot),fileNameExtension:ext,photoType:photoAccessHelper.PhotoType.IMAGE}]);
        if (!result.length || !result[0]) return '';
        const dest = fs.openSync(result[0],fs.OpenMode.WRITE_ONLY);
        try { await fs.copyFile(local,dest.fd); } finally { fs.closeSync(dest); }
        return '已保存到图库';
      } finally { await library.release(); }
    }
    if (action === 'download') return await saveDownload(ctx,local,name);
    if (action === 'share') {
      const data = new systemShare.SharedData({utd:type,uri:uri,title:name});
      await new systemShare.ShareController(data).show(ctx,{});
    } else {
      const mime = utd.getTypeDescriptor(type)?.mimeTypes[0] || 'application/octet-stream';
      await ctx.startAbility({action:'ohos.want.action.viewData',uri:uri,type:mime,flags:wantConstant.Flags.FLAG_AUTH_READ_URI_PERMISSION});
    }
    keep = true;
    return '';
  } finally {
    // Receiving apps can read a granted URI after our ability returns to the foreground.
    if (!keep) fs.rmdirSync(dir);
  }
}
