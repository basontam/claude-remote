import React from 'react'

const types = {
  folder:['文件夹','#c38d33',''], git:['Git 配置','#e77549',''], claude:['Claude 项目说明','#c97552',''],
  markdown:['Markdown','#299e55','M↓'], js:['JavaScript','#ba8a10','JS'], ts:['TypeScript','#3587be','TS'],
  text:['文本','#868a93',''], python:['Python','#4091ae','Py'], shell:['脚本','#628c68','›_'],
  data:['配置与数据','#9672b6','{}'], image:['图片','#a76d9d','▧'], pdf:['PDF 文档','#c75c59','P'],
  word:['文档','#467ebd','W'], sheet:['电子表格','#419367','X'], slides:['演示文稿','#c77248','P'],
  windows:['Windows 可执行程序','#367dc1','⊞'], msi:['Windows 安装包','#347ab8','MS'],
  dmg:['macOS 磁盘映像','#737d90',''], mac:['macOS 安装包','#89765d',''], linux:['Linux 软件包','#b17838',''],
  android:['Android 安装包','#46965b','A'], ios:['iOS 应用包','#4f83bd','i'],
  library:['编译库','#8576a6','L'], binary:['编译产物','#737e90','01'], disk:['磁盘映像','#788499',''],
  font:['字体','#9467a2','Aa'], design:['设计文件','#a75c8d','◇'], database:['数据库','#558b94','DB'],
  book:['电子书','#9b7956','E'], build:['构建配置','#8d794b','⚙'],
  archive:['压缩包','#9f8357','Z'], media:['音视频','#9673af','♪'], code:['源代码','#5c91a9','<>'],
  other:['文件','#858992',''], unsupported:['特殊文件','#858992','⊘'],
} as const
type Kind = keyof typeof types
const groups: Partial<Record<Kind,string>> = {markdown:'md markdown mdx',js:'js jsx cjs mjs',ts:'ts tsx mts cts',
  text:'txt log text out',windows:'exe com scr',msi:'msi msp msix msixbundle appx appxbundle',dmg:'dmg',mac:'pkg mpkg app',linux:'deb rpm appimage snap flatpak flatpakref',android:'apk aab',ios:'ipa',library:'dll dylib so lib a aar',binary:'o obj bin wasm class pdb',disk:'iso img vhd vhdx vmdk',font:'ttf otf woff woff2',design:'fig sketch psd ai eps',database:'db sqlite sqlite3 sql',book:'epub mobi azw3',python:'py pyi',shell:'sh bash zsh ps1 bat cmd',data:'json jsonl yaml yml toml xml ini',
  image:'jpg jpeg png gif svg webp bmp ico avif',pdf:'pdf',word:'doc docx docm dot dotx dotm odt rtf pages',sheet:'xls xlsx xlsm xlsb xlt xltx xltm csv tsv ods numbers',
  slides:'ppt pptx pptm pps ppsx ppsm pot potx odp key',archive:'zip tar gz tgz 7z rar bz2 xz zst cab jar war whl nupkg',media:'mp3 wav mp4 webm mov ogg avi mkv m4a aac flac flv',code:'rs go cs cpp c h java html css vue'}
const extensions = new Map(Object.entries(groups).flatMap(([k,list]) => list.split(' ').map(e=>[e,k as Kind] as const)))
export function fileKind(name:string, kind:'file'|'dir'|'unsupported'='file'):Kind {
  if(kind==='dir') return /\.app$/i.test(name)?'mac':'folder'
  if(kind==='unsupported') return kind
  const n=name.toLowerCase()
  if(['dockerfile','makefile','cmakelists.txt','jenkinsfile','package-lock.json','cargo.lock','yarn.lock','pnpm-lock.yaml'].includes(n))return 'build'
  if(/\.so(?:\.\d+)+$/.test(n))return 'library'
  if(n==='claude.md') return 'claude'
  if(['.gitignore','.gitattributes','.gitmodules','.gitconfig','.gitkeep'].includes(n)) return 'git'
  return n.includes('.') ? extensions.get(n.split('.').pop()!) || 'other' : 'other'
}
export function ClaudeMark() {
  // 采用 Claude 官网导航标识的独立图形，保留官方路径和陶土色。
  return <img src={new URL('./claude-mark.svg',import.meta.url).href} width="17" height="17" alt="" aria-hidden="true" draggable={false}/>
}
export function FileEntryLabel({name,kind='file'}:{name:string;kind?:'dir'|'file'|'unsupported'}) {
  return <><FileTypeIcon name={name} kind={kind}/><span className="file-label" title={name}>{name}</span></>
}
export default function FileTypeIcon({name,kind='file'}:{name:string;kind?:'dir'|'file'|'unsupported'}) {
  const type=fileKind(name,kind), [label,color,mark]=types[type]
  return <span className="file-type-icon" role="img" aria-label={label} title={label} data-file-type={type} style={{color,display:'inline-flex',width:18,height:18,alignItems:'center',justifyContent:'center',flexShrink:0,verticalAlign:'middle'}}>
    {type==='claude'?<ClaudeMark/>:<svg width="17" height="17" viewBox="0 0 20 20" aria-hidden="true">
      {type==='folder'?<path d="M2 5h6l2 2h8v10H2z" fill="currentColor" opacity=".85"/>:
      type==='git'?<><path fill="currentColor" d="m10 0 10 10-10 10L0 10z"/><path stroke="white" fill="none" d="m6 5 7 7M9 8v7"/><g fill="white"><circle cx="9" cy="8" r="1.4"/><circle cx="13" cy="12" r="1.4"/><circle cx="9" cy="15" r="1.4"/></g></>:
      ['word','sheet','slides','pdf'].includes(type)?<><path fill="currentColor" opacity=".22" d="M6 1h7l5 5v13H6z"/><path d="M13 1v5h5" fill="none" stroke="currentColor"/><rect x="1" y="5" width="13" height="12" rx="2" fill="currentColor"/><text x="7.5" y="13.6" fill="white" fontSize={type==='pdf'?'5.3':'8.5'} fontFamily="Segoe UI,sans-serif" fontWeight="700" textAnchor="middle">{type==='pdf'?'PDF':mark}</text></>:
      type==='dmg'||type==='disk'?<><path d="M4 4h12l3 10v3H1v-3z" fill="currentColor" opacity=".22"/><path d="M4 4h12l2.5 9H1.5zM2 14h16v3H2z" stroke="currentColor" strokeWidth="1.3" fill="none"/><circle cx="15.5" cy="15.5" r=".8" fill="currentColor"/></>:
      ['mac','linux','archive'].includes(type)?<><path d="m10 2 8 4-8 4-8-4zM2 7l7.5 4v7L2 14zM11 11l7-4v7l-7 4z" fill="currentColor" opacity=".88"/><path d="m6 4 8 4v4" stroke="var(--desk-plane)" strokeWidth="1.3" fill="none"/></>:
      type==='windows'||type==='msi'?<><rect x="1.5" y="2.5" width="17" height="15" rx="2" fill="currentColor" opacity=".18"/><path d="M3 6h14" stroke="currentColor"/><path d={type==='windows'?'m7 8 5 3-5 3z':'M9 8h2v4h3l-4 3-4-3h3z'} fill="currentColor"/></>:
      mark?<>{type!=='markdown'&&<rect x="0.5" y="1" width="19" height="18" rx="4" fill="currentColor" opacity=".16"/>}<text x="10" y="13.9" textAnchor="middle" fill="currentColor" fontSize="11" fontFamily="Segoe UI, sans-serif" fontWeight="700">{mark}</text></>:
      <><path fill="currentColor" opacity=".36" d="M4 1h8l5 5v13H4z"/><path stroke="currentColor" fill="none" d="M11.5 2v5h5M7 11h7m-7 3h5"/></>}
    </svg>}</span>
}
