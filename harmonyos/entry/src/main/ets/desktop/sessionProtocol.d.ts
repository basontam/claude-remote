export interface ProcessTarget {
  key: string;
  sid: string;
  win: string;
  pane: string;
  dead: string;
  name: string;
}
export interface ProcessInstance {
  pid: number;
  start?: string;
  status?: string | null;
  updatedAt?: number | null;
  ambiguous?: boolean;
  switched?: boolean;
  canonical?: boolean;
  orphan?: boolean;
  detachedTmux?: boolean;
  quietClients?: boolean;
  attachedClients?: number;
  clientIdleSec?: number;
  target?: ProcessTarget | null;
}
export interface EnsureReport {
  state: string;
  instances: ProcessInstance[];
  unidentified?: number[];
}
export interface ProtocolFailure {
  reason: string;
  missingTmux?: boolean;
  transient?: boolean;
  blockKind?: string;
  blockPids?: number[];
}
export interface TargetPidStart {
  pid: number;
  start: string;
}
export interface ConflictRecommendation {
  keepPid: number;
  terminatePids: number[];
  reason: string;
}
export function parseEnsureReport(raw: string): EnsureReport;
export function classifyProtocolError(diagnostic: string): ProtocolFailure;
export function reclaimCommand(runtime: string, sid: string, pid: number, start: string): string;
export function resolveCommand(runtime: string, sid: string, keepPid: number, targets: TargetPidStart[]): string;
export function recommendConflictResolution(instances: ProcessInstance[]): ConflictRecommendation;
