export function projectFileRoot(cwd:string):string;
export function deliveryReference(raw:string,cwd:string,root:string):FileRef | null;
export function messageFileLink(raw:string,cwd:string,root:string,refs:FileRef[]):FileRef | undefined;
export function fileLabel(path:string):string;
export interface FileRef { path:string; line?:number; root?:string; alternatives?:string[]; siblingCandidates?:Choice[]; spelling?:string }
export interface Choice {path:string;root?:string}
export interface Matches {matches:string[];complete:boolean}
export interface Info {kind:string;size:number}
export interface Located {path?:string;root?:string;info?:Info;choices?:string[];choiceItems?:Choice[];complete?:boolean}
export function messageFiles(text:string,cwd:string,root:string,toolPath?:string): FileRef[];
export function isDeliverableAttachment(ref:FileRef): boolean;
export function attachmentFiles(refs:FileRef[]): FileRef[];
export function findDelivery(ref:FileRef,inspect:(path:string,root?:string)=>Promise<Info>,find?:(name:string,root?:string)=>Promise<Matches>):Promise<Located>;
export function projectQueryPath(root:string,path:string,name:string):string;
export interface ReadBlock {kind:string;depth:number;text:string;refs:FileRef[]}
export function markdownBlocks(text:string,cwd:string,root:string):ReadBlock[];

export interface InlineSegment { text: string; changed: boolean }
export interface DiffRow {
  kind: 'meta' | 'hunk' | 'ctx' | 'del' | 'add';
  oldLine?: number;
  newLine?: number;
  prefix: string;
  text: string;
  segments?: InlineSegment[];
}
export interface ParsedDiff {
  rows: DiffRow[];
  added: number;
  removed: number;
  hasLineNumbers: boolean;
}
export function parseDiff(raw: string): ParsedDiff;

export interface AnsiStyle {
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  fgPalette?: number;
  bgPalette?: number;
  fgHex?: string;
  bgHex?: string;
}
export interface AnsiSegment { text: string; style: AnsiStyle }
export function hasAnsiCodes(input: string): boolean;
export function parseAnsiSegments(input: string): AnsiSegment[];

export interface JsonNodeItem {
  id: string;
  parentId: string;
  depth: number;
  key: string;
  valueText: string;
  valueKind: 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null';
  childCount: number;
}

export interface MarkdownRun {text:string;bold?:boolean;italic?:boolean;strike?:boolean;code?:boolean;math?:boolean;footnote?:boolean;href?:string;token?:string}
export interface MarkdownBlock {
  kind:string;
  language:string;
  align:string[];
  depth:number;
  prefix:string;
  indent:number;
  quote:boolean;
  runs:MarkdownRun[];
  cells:MarkdownRun[][][];
  rawText?:string;
  taskChecked?:boolean;
  alertKind?:string;
  alertTitle?:string;
  summary?:string;
  defaultOpen?:boolean;
  bodyMarkdown?:string;
  imageAlt?:string;
  imageHref?:string;
  diffRows?:DiffRow[];
  diffAdded?:number;
  diffRemoved?:number;
  tableMeta?:string;
  jsonSummary?:string;
  jsonNodes?:JsonNodeItem[];
  children?:MarkdownBlock[];
}
export function chatMarkdown(text:string,cwd?:string,root?:string):MarkdownBlock[];
