// Render the Mac component once at build time. Rasterize its SVG text on the build host so phone font support cannot drop glyphs.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Resvg } = require('@resvg/resvg-js');
const sdk = process.env.DEVECO_SDK_HOME || '/Applications/DevEco-Studio.app/Contents/sdk';
const ts = require(path.join(sdk, 'default/openharmony/ets/build-tools/ets-loader/node_modules/typescript'));
const source = fs.readFileSync('../src/renderer/components/FileTypeIcon.tsx', 'utf8')
  .replace("new URL('./claude-mark.svg',import.meta.url).href", "'claude-mark.svg'");
const compiled = ts.transpileModule(source + '\nexport { groups,types }', {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true, target: ts.ScriptTarget.ES2020 }
});
const esc = x => String(x).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
const attrs = { textAnchor:'text-anchor', fontFamily:'font-family', fontSize:'font-size', fontWeight:'font-weight', strokeWidth:'stroke-width' };
const react = { Fragment:'fragment', createElement(tag,props,...kids) {
  if (typeof tag === 'function') return tag(props);
  const children = kids.filter(v => v !== false && v != null).map(v => typeof v === 'object' ? v.markup : esc(v)).join('');
  if (tag === 'fragment') return {markup:children};
  const at = Object.entries(props || {}).filter(([k]) => k !== 'style').map(([k,v]) => ' '+(attrs[k]||k)+'="'+esc(v)+'"').join('');
  return {markup:'<'+tag+at+'>'+children+'</'+tag+'>'};
}};
const api = {};
vm.runInNewContext(compiled.outputText, {exports:api,require:() => react});
const media = 'entry/src/main/resources/base/media';
fs.mkdirSync(media, { recursive:true });
const specials = {folder:['folder','dir'],git:['.gitignore'],claude:['CLAUDE.md'],build:['Dockerfile'],unsupported:['unknown','unsupported']};
const fontFiles = [
  '/System/Library/Fonts/Supplemental/Arial Bold.ttf',
  '/System/Library/Fonts/Supplemental/Arial.ttf',
  '/Library/Fonts/Arial Unicode.ttf'
].filter(p => fs.existsSync(p));
for (const [kind, [,color]] of Object.entries(api.types)) {
  const [name,type='file'] = specials[kind] || ['file.'+(api.groups[kind] || 'unknown').split(' ')[0]];
  if (api.fileKind(name,type) !== kind) throw Error('Desktop icon sample mismatch for '+kind);
  const svg = kind === 'claude' ? fs.readFileSync('../src/renderer/components/claude-mark.svg','utf8')
    : api.default({name,kind:type}).markup.match(/<svg\b[\s\S]*?<\/svg>/)[0].replace('<svg ','<svg xmlns="http://www.w3.org/2000/svg" ').replaceAll('currentColor',color).replaceAll('var(--desk-plane)','#fff');
  const png = new Resvg(svg,{fitTo:{mode:'width',value:192},font:{fontFiles,loadSystemFonts:!fontFiles.length,sansSerifFamily:'Arial'}}).render();
  if (!png.pixels.some((alpha,i) => i%4 === 3 && alpha > 0)) throw Error('Empty file icon: '+kind);
  fs.writeFileSync(media+'/filetype_'+kind+'.png',png.asPng());
}
const groups=Object.entries(api.groups).flatMap(([k,list])=>list.split(' ').map(ext => "  '"+ext+"':'"+k+"'"));
const mapping = "const extensions: Record<string,string> = {\n"+groups.join(',\n')+"\n};\n";
const resolver = api.fileKind.toString().replace(/function fileKind\(name, kind = 'file'\)/,"export function fileKind(name: string, kind: string = 'file'): string").replace("extensions.get(n.split('.').pop())","extensions[n.split('.').pop() || '']");
const assets = Object.keys(api.types).map(k => "  '"+k+"':$r('app.media.filetype_"+k+"')").join(',\n');
const images = "\nconst icons: Record<string,Resource> = {\n"+assets+"\n};\nexport function fileIcon(path:string,kind:string='file'):Resource {\n  return icons[fileKind(path.split('/').pop() || path,kind)];\n}\n";
fs.writeFileSync('entry/src/main/ets/services/FileType.ets', '// Generated from the desktop FileTypeIcon component.\n'+mapping+resolver+'\n'+images);
