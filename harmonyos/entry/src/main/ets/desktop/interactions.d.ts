export interface NativeReceipt {commandId?:string;deliveryId?:string;operation?:string}
export interface Message { agentLabel?:string; detail?:string; isError?:boolean; revision?:string; history?:string;historyText?:string;historyDigest?:string;logOffset?:number;nativeQueue?:NativeReceipt; id: string; kind: string; text: string; turnId?: string; expanded?: boolean; cwd?: string; tool?: string; name?: string; path?: string }
export interface Option { index:number; label:string; description?:string; freeText:boolean; isSubmit?:boolean; checked?:boolean; selected:boolean }
export interface Tab { label:string; active:boolean; done:boolean }
export interface Question { id:string; signature:string; kind:string; title:string; badge:string; contextLines:string[]; selectedIndex:number; options:Option[]; multiSelect:boolean; canCancel:boolean; tabs?:Tab[] }
export interface QuestionAction { type:string; index?:number; text?:string }
export interface KeyStep { data:string; delayMs:number }
export function parseTerminalPromptLines(lines:string[]): Question | undefined;
export function buildPromptKeystrokes(question:Question,action:QuestionAction): KeyStep[];
export function conversationRows(records:Message[],active:boolean,autoCollapse:boolean,overrides:Record<string,boolean>,backgroundLabel?:string): Message[];
