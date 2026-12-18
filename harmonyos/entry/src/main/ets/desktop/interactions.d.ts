export interface NativeReceipt {commandId?:string;deliveryId?:string;operation?:string}
export interface UsageInfo {input?:number;output?:number;cacheCreate?:number;cacheRead?:number;messageId?:string}
export interface LiveStep {id:string;name?:string;text:string;command?:string;detail?:string;running?:boolean;failed?:boolean;startedAt?:number;finishedAt?:number;durationMs?:number}
export interface ActiveAgentItem {key:string;name:string;activity?:string;startedAt:number;phase:string}
export interface ActiveShellItem {key:string;taskId?:string;label:string;command:string;startedAt:number;phase:string}
export interface TurnStats {finishedAt:number;durationMs:number;totalTokens:number}
export interface ActiveAgentRef {key:string;childId?:string}
export interface AgentEventPayload {key?:string;record?:string;childId?:string;taskId?:string|null;phase?:string}
export interface Message {
  agent?:AgentEventPayload;
  agentLabel?:string;
  agentName?:string;
  agentCount?:number;
  agentStartedAt?:number;
  liveAgents?:ActiveAgentItem[];
  shellCount?:number;
  shellLabel?:string;
  shellStartedAt?:number;
  liveShells?:ActiveShellItem[];
  focusPhrase?:string;
  background?:boolean;
  description?:string;
  backgroundTaskId?:string;
  stoppedShellTask?:string;
  thinkingSummary?:boolean;
  summaryHeadline?:string;
  failedCount?:number;
  liveProse?:boolean;
  suppressAuthor?:boolean;
  agentPhase?:string;
  stoppedAgentTask?:string;
  detail?:string;
  runningCmd?:string;
  activeToolId?:string;
  activeToolName?:string;
  cmdStartedAt?:number;
  startedAt?:number;
  liveSteps?:LiveStep[];
  turnStats?:TurnStats;
  usage?:UsageInfo;
  durationMs?:number;
  time?:string;
  isError?:boolean;
  revision?:string;
  history?:string;
  historyText?:string;
  historyDigest?:string;
  logOffset?:number;
  nativeQueue?:NativeReceipt;
  id: string;
  kind: string;
  text: string;
  turnId?: string;
  expanded?: boolean;
  cwd?: string;
  tool?: string;
  name?: string;
  path?: string;
  before?: string;
  after?: string;
  inProcess?: boolean;
  pairedWithStart?: boolean;
  failed?: boolean;
  hasResult?: boolean;
  resultText?: string;
  patch?: string;
}
export interface Option { index:number; number?:number; label:string; description?:string; freeText:boolean; isSubmit?:boolean; checked?:boolean; selected:boolean }
export interface Tab { label:string; active:boolean; done:boolean; isSubmit?:boolean }
export interface Question { id:string; signature:string; kind:string; title:string; badge:string; contextLines:string[]; selectedIndex:number; options:Option[]; multiSelect:boolean; canCancel:boolean; tabs?:Tab[]; activeTabIndex?:number; isSubmitTab?:boolean; hint?:string }
export interface QuestionAction { type:string; index?:number; text?:string }
export interface KeyStep { data:string; delayMs:number }
export function parseTerminalPromptLines(lines:string[], styledLines?:string[]): Question | undefined;
export function buildPromptKeystrokes(question:Question,action:QuestionAction): KeyStep[];
export function initialTurnIndex(records:Message[]): number;
export function conversationRows(records:Message[],active:boolean,autoCollapse:boolean,overrides:Record<string,boolean>,backgroundLabel?:string,terminalBusy?:boolean,terminalIdle?:boolean,hasPendingNewTurn?:boolean,firstTurn?:number): Message[];
export function activeAgentRefs(records:Message[]): ActiveAgentRef[];
