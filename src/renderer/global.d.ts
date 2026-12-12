import type { UpdaterState } from '../shared/updater'
// 全局类型声明 — window.ttmux API（由 preload 脚本暴露）
export {}
import type { FileDirectory, RemoteBinding, RemoteStatus } from '../shared/remoteWorkspace'
import type { BallEvent, NewNotification, NotificationPane } from '../shared/notification'

declare global {
  interface Window {
    ttmux: {
      tokenActivity:(target:import('../shared/tokenActivity').ActivityTarget)=>Promise<import('../shared/tokenActivity').TokenActivity>
      remoteQuota: import('../shared/remoteQuota').RemoteQuotaAPI
      attachments: { pick:()=>Promise<string[]>; capture:()=>Promise<string>; crop:(rect:{x:number;y:number;width:number;height:number}|null)=>Promise<string|null>;clipboard():Promise<{files:string[];image:boolean;imageId?:string;text:string}>;send(id:number,key:string,path:string):Promise<string>; cancel(key:string):Promise<void>; remove?:(id:number,remotePath:string)=>Promise<boolean> }
      workbench: {
        request(args: Record<string,unknown>): Promise<any>
        installQuotaProvider():Promise<void>
        exportGuard(kind?:'guide'): Promise<string|null>
        legacy():Promise<any>
        folder(): Promise<string|null>
        executable(): Promise<string|null>
        cancel(key:string):Promise<void>
        progress(fn: (key:string,data:any)=>void): ()=>void
      }
      copyText(value:string):Promise<void>
      remote: {
        prefer(id:number|null,selectedHost?:string):Promise<void>
        subagentTranscript(id:number,tool:string,childId:string,identity:string,offset:number):Promise<import('../shared/conversation').TranscriptPage>
        transcript(id:number,identity:string,offset:number,knownAgents?:import('../shared/conversation').KnownAgentHint[],forceReconcile?:boolean):Promise<import('../shared/conversation').TranscriptPage>
        peekTranscript?(id:number,identity:string,offset:number):Promise<import('../shared/conversation').TranscriptPage>
        earlierTranscript(id:number,identity:string,before:number):Promise<import('../shared/conversation').TranscriptPage>
        verifyFile(id:number,key:string,path:string,pair:{local:string;remote:string},projectRoot?:string):Promise<{state:string;at?:number;relative?:string}>
        directory(id:number):Promise<FileDirectory|null>
        bindingRoot(id:number,target:RemoteBinding):Promise<void>
        revealDownload(id:number):Promise<void>
        files(id:number,key:string,req:string,op:'list'|'preview'|'download'|'upload'|'delete-file'|'inspect'|'find'|'search'|'exists-batch',path:string,offset?:number,projectRoot?:string):Promise<any>
        createFolder(id:number,key:string,path:string,name:string,projectRoot?:string):Promise<void>
        cancel(req:string):Promise<void>
        onProgress(cb:(req:string,bytes:number,size:number)=>void):()=>void
        status(id:number): Promise<RemoteStatus | undefined>
        retry(id:number): Promise<void>
        detachPeers?(id:number): Promise<{ detached: number; reason?: string }>
        continueSession(id:number, hostDirectory?:string): Promise<void>
        reclaim?(id:number, expectedPid:number, hostDirectory?:string): Promise<{ ok: boolean; error?: string }>
        resolveConflict?(id:number, keepPid:number, terminatePids:number[], hostDirectory?:string): Promise<{ ok: boolean; error?: string }>
        inspectSession?(id:number): Promise<import('../main/sessionProtocol').EnsureReport | undefined>
        warmup?(host:string): Promise<void>
        prepareNewSession?(host:string): Promise<{ directLaunch: boolean; initialControls?: import('../shared/remoteWorkspace').InitialControls }>
        commands?(host:string, projectDir?:string, force?:boolean): Promise<import('../shared/composerCommands').RemoteCommandCatalog>
        wake(): Promise<void>
        onStatus(cb:(id:number,s:RemoteStatus)=>void): ()=>void
        onDirectoryChanged(cb:(id:number)=>void):()=>void
        onTranscriptChanged(cb:(id:number,token:string)=>void):()=>void
        onApprovalsChanged?(cb:(id:number)=>void):()=>void
      }
      pty: {
        submitMessage:(target:import('../shared/sessionControls').ControlTarget,text:string,mode?:'enter'|'sendNow'|'directSteer',sequence?:string)=>Promise<'written'|'unavailable'|'uncertain'>
        submitMessageDetailed:(target:import('../shared/sessionControls').ControlTarget,text:string,mode?:'enter'|'sendNow'|'directSteer',sequence?:string)=>
          Promise<{status:'written'|'unavailable'|'uncertain';reason?:string}>
        clearDraft?:(target:import('../shared/sessionControls').ControlTarget,lines?:number)=>Promise<boolean>
        create: (opts: { cols: number; rows: number; cwd?: string; paneId?:number; remote?:RemoteBinding; ticket?:string; ensureDirectory?:string; freshLaunch?:{ title?:string; directory?:string } }) => Promise<{ id: number; pid: number; cwd?: string; cwdFallback?: boolean; shellName?: string }>
        writePromptKey: (target:import('../shared/sessionControls').ControlTarget,data:string) => Promise<boolean>
        write: (id: number, data: string) => Promise<void>
        resize: (id: number, cols: number, rows: number) => Promise<void>
        kill: (id: number) => Promise<void>
        isProcessRunning: (id: number, processName: string) => Promise<boolean>
        isAgentRunning: (id: number) => Promise<boolean>
        isRemoteLaunched: (id: number) => Promise<boolean>
        onData: (cb: (id: number, data: string, token?:string) => void) => () => void
        onExit: (cb: (id: number, exitCode: number) => void) => () => void
      }
      window: {
        nativeKeys: (active:boolean) => void
        minimize: () => void
        maximize: () => void
        close: () => void
        focus?: () => Promise<void>
        onFullScreenChange?: (cb: (fullscreen: boolean) => void) => () => void
      }
      fs: {
        readDir: (path: string) => Promise<any[]>
        readFile: (path: string) => Promise<string>
        readFileBuffer: (path: string) => Promise<ArrayBuffer>
        stat: (path: string) => Promise<any>
        gitDiff: (cwd: string) => Promise<string>
        gitStatus: (cwd: string) => Promise<string>
        gitBranch: (cwd: string) => Promise<string>
        gitLog: (cwd: string, count?: number) => Promise<{ hash: string; short: string; message: string; author: string; time: string }[]>
        gitBranchList: (cwd: string) => Promise<{ name: string; current: boolean }[]>
        gitAdd: (cwd: string, files: string[]) => Promise<true | { error: string }>
        gitCommit: (cwd: string, message: string) => Promise<true | { error: string }>
        gitPush: (cwd: string) => Promise<{ ok: boolean; output?: string; error?: string }>
        gitPull: (cwd: string) => Promise<{ ok: boolean; output?: string; error?: string }>
        readMemory: (cwd: string) => Promise<{ type: string; path: string; content: string }[]>
        writeMemory: (filePath: string, content: string) => Promise<true | { error: string }>
        home: () => Promise<string>
        pickDir: () => Promise<string | null>
      }
      paste: {
        pathForFile: (file: File) => string
        image: () => Promise<{ placeholder: string; path: string } | null>
        filePaths: (paths: string[]) => Promise<string | null>
      }
      notify: {
        toast: (event: NewNotification) => Promise<number>
        list: () => Promise<BallEvent[]>
        setPanes: (panes: NotificationPane[]) => Promise<void>
        onChange: (cb: (events: BallEvent[]) => void) => () => void
        onOpen: (cb: (event: BallEvent) => void) => () => void
        readEvent: (eventId: number) => Promise<void>
        agentNeedsAttention: (info: { agent: string; tool: string; message: string; paneId?: number }) => Promise<void>
      }
      notch?: {
        updateStatus: (status: Partial<import('../shared/notchStatus').NotchSessionStatus>) => Promise<void>
        clearPane: (paneId: number) => Promise<void>
      }
      onFocusPane: (cb: (paneId: number) => void) => () => void
      localTask: (ptyId: number) => Promise<{ sessionId: string; cwd: string; restoreCommand: string } | null>
      session: {
        onFlush: (cb: () => Promise<void>) => () => void
        save: (data: any) => Promise<void>
        load: () => Promise<any>
        saveBuffer?: (key: string, content: string) => Promise<boolean>
        loadBuffer?: (key: string) => Promise<string | null>
        pruneBuffers?: (validKeys: string[]) => Promise<void>
      }
      config: {
        load: () => Promise<any>
        save: (config: any) => Promise<any>
        setBallVisible: (visible: boolean) => Promise<boolean>
        onBallVisibility: (cb: (visible: boolean) => void) => () => void
        path: () => Promise<string>
      }
      floatingBall?: {
        onVisibilityChange: (cb: (visible: boolean) => void) => () => void
      }
      memories: {
        load: (cwd?: string) => Promise<any[]>
        save: (memories: any[], cwd?: string) => Promise<void>
      }
      prompts: {
        load: () => Promise<any[]>
        save: (prompts: any[]) => Promise<void>
      }
      socket: {
        onRequest: (cb: (req: { id: number; action: string; params: any }) => void) => () => void
        respond: (id: number, result: any) => void
        onNotify: (cb: (params: any) => void) => () => void
      }
      claude: {
        bind: (paneId: number, cwd: string) => Promise<void>
        unbind: (paneId: number) => Promise<void>
        state: (paneId: number) => Promise<any>
        rescan: (paneId: number) => Promise<void>
        usageHistory: (paneId: number) => Promise<any[]>
        ingest: (paneId: number, json: string) => Promise<void>
        setActivePane: (paneId: number) => Promise<void>
        onUpdate: (cb: (states: Record<number, any>) => void) => () => void
      }
      relay: {
        installCommand: () => Promise<string>
        status: (host: string) => Promise<import('../shared/remoteRelay').RemoteRelayStatus>
        set: (host: string, enabled: boolean) => Promise<import('../shared/remoteRelay').RemoteRelayStatus>
      }
      vault: {
        scan: () => Promise<any[]>
        readSession: (filePath: string) => Promise<string>
        findSessionByCwd: (cwd: string) => Promise<{ sessionId: string; title: string; updatedAt: number; messageCount: number; agentVariant?: string } | null>
      }
      url: {
        detect: (paneId: number, text: string) => Promise<any>
        openExternal: (url: string) => Promise<void>
      }
      browser: {
        previewRemote(ptyId: number, key: string, path: string, projectRoot?: string): Promise<{id: string; url: string; partition: string}>
        previewLocal(path: string): Promise<{id: string; url: string; partition: string}>
        releasePreview(id: string): Promise<void>
        onOpenTab: (cb: (request: {guestId: number; url: string}) => void) => () => void
      }
      completion: {
        getCommands: () => Promise<string[]>
      }
      recent: {
        list: () => Promise<string[]>
        add: (folderPath: string) => Promise<string[]>
        clear: () => Promise<string[]>
      }
      menu: {
        on: (channel: string, cb: (...args: any[]) => void) => () => void
      }
      updater: {
        state: () => Promise<UpdaterState>
        dismissUpdated: () => Promise<void>
        check: () => Promise<{ status: string; version?: string; publishedVersion?:string; message?: string }>
        download: () => Promise<{ success: boolean; error?: string }>
        install: (force?: boolean) => Promise<'busy'|'installing'|undefined>
        onState: (cb: (state: UpdaterState) => void) => () => void
        onAvailable: (cb: (info: { version: string; releaseNotes: string; releaseDate: string }) => void) => () => void
        onProgress: (cb: (data: { percent: number }) => void) => () => void
        onDownloaded: (cb: (data: { path: string; version: string }) => void) => () => void
        onError: (cb: (data: { message: string }) => void) => () => void
      }
    }
  }
}
