import { common } from '@kit.AbilityKit';
import { image } from '@kit.ImageKit';
import { util } from '@kit.ArkTS';
import { fileIo as fs, fileUri, picker } from '@kit.CoreFileKit';
import { photoAccessHelper } from '@kit.MediaLibraryKit';

export interface Attachment {path:string;name:string;photo:boolean;localUri?:string;thumb?:string}
export async function pickAttachments(ctx:common.UIAbilityContext,photos:boolean):Promise<string[]> {
  if (photos) {
    const options=new photoAccessHelper.PhotoSelectOptions();
    options.MIMEType=photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE;
    options.maxSelectNumber=100;
    return (await new photoAccessHelper.PhotoViewPicker().select(options)).photoUris;
  }
  const options=new picker.DocumentSelectOptions();
  options.maxSelectNumber=100;
  return new picker.DocumentViewPicker(ctx).select(options);
}
export function selectedName(uri:string):string {
  const name=new fileUri.FileUri(uri).name;
  if (!name || /[\/\\\x00-\x1f\x7f]/.test(name) || name==='.' || name==='..') throw Error('文件名无效');
  return name;
}
export function messageWithAttachments(body:string,files:Attachment[]):string {
  const cleanBody = (body || '').replace(/\r\n?/g, '\n').trim();
  return [cleanBody,...files.map((a:Attachment) => '"' + a.path.replace(/"/g,'\\"') + '"')].filter((v:string) => !!v).join(' ');
}
export interface AttachmentMessage {body:string;files:Attachment[]}
export function attachmentDisplayName(files:Attachment[], index:number):string {
  const item = files[index];
  if (!item) return '';
  if (!item.photo) return item.name;
  let seq = 0;
  for (let i = 0; i <= index && i < files.length; i++) {
    if (files[i].photo) seq += 1;
  }
  return '图片' + String(Math.max(1, seq));
}
export function attachmentMessage(text:string,root:string,known:Attachment[]):AttachmentMessage {
  const prefix=root.replace(/^\/opt\/claude-code\/workspace(?=\/|$)/,'/workspace')+'/.tmp/';
  const files:Attachment[]=[];
  const body=text.replace(/"((?:\\"|[^"\n])+)"/g,(original:string,quoted:string):string => {
    const path=quoted.replace(/\\"/g,'"');
    if (!path.startsWith(prefix)) return original;
    const name=path.slice(prefix.length);
    if (!name || /[\/\\\x00-\x1f\x7f]/.test(name) || name==='.' || name==='..') return original;
    files.push(known.find((a:Attachment) => a.path===path) || {path:path,name:name,photo:/\.(png|jpe?g|gif|webp|heic|heif|bmp)$/i.test(name)});
    return '';
  }).trimEnd();
  return {body:files.length ? body : text,files:files};
}

export async function cacheThumbnail(ctx:common.UIAbilityContext,uri:string):Promise<string> {
  const target=ctx.cacheDir + '/thumb-' + util.generateRandomUUID() + '.jpg';
  const data=uri.startsWith('data:image/') ? new util.Base64Helper().decodeSync(uri.slice(uri.indexOf(',')+1)) : undefined;
  const input=data ? undefined : fs.openSync(uri,fs.OpenMode.READ_ONLY);
  try {
    const source=data ? image.createImageSource(data.buffer.slice(data.byteOffset,data.byteOffset+data.byteLength) as ArrayBuffer) : image.createImageSource(input!.fd);
    try {
      const size=(await source.getImageInfo()).size;
      const scale=Math.min(1,128/Math.max(size.width,size.height));
      const pixel=await source.createPixelMap({desiredSize:{width:Math.max(1,Math.round(scale*size.width)),height:Math.max(1,Math.round(scale*size.height))}});
      try {
        const output=fs.openSync(target,fs.OpenMode.CREATE | fs.OpenMode.WRITE_ONLY);
        const packer=image.createImagePacker();
        try { await packer.packToFile(pixel,output.fd,{format:'image/jpeg',quality:80}); }
        finally { fs.closeSync(output); await packer.release(); }
      } finally { await pixel.release(); }
    } finally { await source.release(); }
    return fileUri.getUriFromPath(target);
  } finally { if (input) fs.closeSync(input); }
}
