import React, { useState, useEffect, useLayoutEffect, useRef } from 'react'
import { useTheme } from '../App'
import TokenActivityPanel from './TokenActivityPanel'
import AdvisorSettings from './AdvisorSettings'
import RemoteRelaySettings from './RemoteRelaySettings'
import StatusQuotas from './StatusQuotas'
import brandIcon from '../../../resources/icon-64.png?url'
import ClientUpdateCard from './ClientUpdateCard'
import {FileEntryLabel} from './FileTypeIcon'
import './SettingsPanel.css'

interface CustomCommand {
  id: string
  name: string
  command: string
  description?: string
  tags?: string[]
}

interface McpServer {
  name: string
  command: string
  args?: string[]
  enabled: boolean
}

interface Config {
  fontFamily: string
  fontSize: number
  lineHeight: number
  cursorBlink: boolean
  cursorStyle: 'block' | 'underline' | 'bar'
  shell: string
  defaultAgent: string
  newSessionClaude?: 'ask' | 'always' | 'never'
  theme: string
  enableNotifications: boolean
  notificationSound: boolean
  ttmuxExecutable?: string
  updateServerUrl?: string
  customCommands?: CustomCommand[]
  mcpServers?: McpServer[]
  // B4：悬浮球（桌宠）设置
  ballVisible?: boolean
  ballDoNotDisturb?: boolean
  ballDndStart?: string
  ballDndEnd?: string
  ballClickThrough?: boolean
  ballShape?: 'A' | 'B'
  ballSize?: 64 | 96 | 128
  autoCollapseWorkDetails?: boolean
  claudeWorkspacePath?: string
  claudeWorkspaceScope?: 'remote' | 'local' | ''
}

const DEFAULT_CONFIG: Config = {
  fontFamily: '"Cascadia Code", "Microsoft YaHei", Consolas, monospace',
  fontSize: 14,
  lineHeight: 1.2,
  cursorBlink: true,
  cursorStyle: 'block',
  shell: 'auto',
  defaultAgent: 'claude',
  theme: 'light',
  enableNotifications: true,
  notificationSound: false,
  customCommands: [],
  mcpServers: [],
  ballVisible: true,
  ballDoNotDisturb: false,
  ballClickThrough: false,
  ballSize: 64,
  autoCollapseWorkDetails: true,
  claudeWorkspacePath: '',
  claudeWorkspaceScope: '',
}

export type SettingsDestination = 'hosts' | 'diagnostics' | 'directories' | 'background' | 'version' | 'upgrade'
interface Props {
  usageHost:string
  remoteHost?:string
  usageSession?:string
  remoteQuota?:React.ComponentProps<typeof StatusQuotas>
  section?: string
  onClose: () => void
  syncSurface:HTMLElement
  detailTitle?:string
  onNavigate:(destination?:{target:SettingsDestination;settingsTitle:string})=>void
}
const pageNames = ['工作台','连接与同步','通知与额度','更新'] as const
const icons = ['M3 4h18v15H3z M7 9l3 3-3 3m6 0h4','M3 8h16l-4-4 M21 16H5l4 4','M12 2a9 9 0 1 0 .1 0 M4 13q4-3 8 0t8 0','M12 3v12m-5-5 5 5 5-5 M4 17v4h16v-4']
type SettingsPage = typeof pageNames[number]
function pageFor(section?: string): SettingsPage {
  if (section === '悬浮球') return '通知与额度'
  if (section === '客户端更新') return '更新'
  return pageNames.find(page => page === section) || '工作台'
}

export default function SettingsPanel({ onClose, section, onNavigate, syncSurface, detailTitle, usageHost, remoteHost, usageSession, remoteQuota }: Props) {
  const [page, setPage] = useState<SettingsPage>(() => pageFor(section))
  useEffect(() => setPage(pageFor(section)), [section])
  const [advanced, setAdvanced] = useState(false)
  const [initial, setInitial] = useState<Config>()
  const mac = /Mac/.test(navigator.platform)
  const [config, setConfig] = useState<Config>(DEFAULT_CONFIG)
  const [saving, setSaving] = useState(false)
  const [ballVisible, setBallVisible] = useState(true)
  const [changingBall, setChangingBall] = useState(false)
  useEffect(() => window.ttmux.config.onBallVisibility(setBallVisible), [])
  async function changeBallVisibility(visible: boolean) {
    setChangingBall(true)
    setError('')
    try {
      const saved = await window.ttmux.config.setBallVisible(visible)
      if (saved !== visible) throw new Error()
    } catch {
      setError('未能更改悬浮球显示状态，请重试。')
    } finally {
      setChangingBall(false)
    }
  }
  const [error, setError] = useState('')
  const dialogRef = useRef<HTMLDialogElement>(null)
  const detailRef = useRef<HTMLDivElement>(null)
  const backRef = useRef<HTMLButtonElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const saveRef = useRef<HTMLButtonElement>(null)
  const { theme, setTheme } = useTheme()
  useLayoutEffect(() => {
    const dialog = dialogRef.current!
    dialog.showModal()
    closeRef.current?.focus()
    return () => dialog.close()
  }, [])
  useLayoutEffect(()=>{
    const original=syncSurface.parentElement
    if(!detailTitle || !original || !detailRef.current)return
    detailRef.current.appendChild(syncSurface)
    backRef.current?.focus()
    return ()=>{original.appendChild(syncSurface)}
  },[detailTitle,syncSurface])
  // V6-3：全局热键单独管理 —— 注册可能被系统拒绝，需要独立的即时反馈，
  // 不能混在「保存后统一生效」的 config 表单里
  const [hotkeyInput, setHotkeyInput] = useState('')
  const [hotkeyMsg, setHotkeyMsg] = useState('')
  const [quotaStatus,setQuotaStatus]=useState('')
  const [configuringQuota,setConfiguringQuota]=useState(false)
  const [remoteFolder, setRemoteFolder] = useState<{ path: string; parent: string; children: string[]; files:string[] } | null>(null)
  const [browsingRemote, setBrowsingRemote] = useState(false)
  const [workspaceBrowseErr, setWorkspaceBrowseErr] = useState('')
  const browseHost = usageHost || remoteHost || ''
  const formatRemoteDisplay = (p: string) =>
    p.replace(/^\/opt\/claude-code\/workspace(?=\/|$)/, '/workspace')
  const toRemoteHostPath = (p: string) =>
    p.trim().replace(/^\/workspace(?=\/|$)/, '/opt/claude-code/workspace').replace(/\/+$/, '') || '/opt/claude-code/workspace/claude'
  const openRemoteWorkspaceBrowser = async (targetPath?: string) => {
    if (!browseHost) {
      setWorkspaceBrowseErr('请先配置或选择一台 SSH 远端主机')
      return
    }
    setBrowsingRemote(true)
    setWorkspaceBrowseErr('')
    const requested = targetPath
      ? toRemoteHostPath(targetPath)
      : (config.claudeWorkspacePath?.trim() && config.claudeWorkspaceScope !== 'local'
        ? toRemoteHostPath(config.claudeWorkspacePath)
        : '/opt/claude-code/workspace/claude')
    try {
      const res = await window.ttmux.workbench.request({ host: browseHost, op: 'folders', path: requested })
      setRemoteFolder(res)
    } catch (e) {
      if (!targetPath && requested !== '/opt/claude-code/workspace') {
        try {
          const fallback = await window.ttmux.workbench.request({ host: browseHost, op: 'folders', path: '/opt/claude-code/workspace' })
          setRemoteFolder(fallback)
          return
        } catch { /* fall through to error */ }
      }
      setWorkspaceBrowseErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBrowsingRemote(false)
    }
  }
  const pickLocalWorkspace = async () => {
    setWorkspaceBrowseErr('')
    try {
      const picked = await window.ttmux.fs.pickDir()
      if (picked) {
        setRemoteFolder(null)
        setConfig(s => ({ ...s, claudeWorkspacePath: picked, claudeWorkspaceScope: 'local' }))
      }
    } catch (e) {
      setWorkspaceBrowseErr(e instanceof Error ? e.message : String(e))
    }
  }
  useEffect(()=>window.ttmux.workbench.progress((key,p)=>{if(key==='quotaProvider')setQuotaStatus('正在下载 '+Math.round(p.completedBytes/1048576)+' MiB'+(p.totalBytes?' / '+Math.round(p.totalBytes/1048576)+' MiB':''))}),[])

  useEffect(() => {
    if (window.ttmux?.config?.load) {
      window.ttmux.config.load().then((cfg: any) => {
        if (cfg) { const saved = { ...DEFAULT_CONFIG, ballShape:localStorage.getItem('ball-shape') === 'B' ? 'B' : 'A', ...cfg }; setInitial(saved); setConfig(saved); setBallVisible(cfg.ballVisible !== false) }
      }).catch(() => setError('读取设置失败，请关闭后重试。'))
    }
    // 读取当前热键状态（configured 是用户配置值，active 表示是否真的注册成功）
    ;(window as any).ttmux?.hotkey?.get?.().then((h: any) => {
      if (!h) return
      setHotkeyInput(h.configured ?? h.accelerator ?? '')
      if (h.configured && !h.active) {
        setHotkeyMsg(`✗ ${h.configured} 注册失败（可能被其他程序占用）`)
      }
    }).catch(() => {})
  }, [])

  const save = async () => {
    if (!initial || saving) return
    setSaving(true)
    setError('')
    try {
      const changes = Object.entries(config).filter(([key, value]) => value !== initial[key as keyof Config])
      if (changes.length) {
        // 保存接口返回写入后回读的配置，写盘失败时可能仍返回旧值。
        const stored = await window.ttmux.config.save(Object.fromEntries(changes)) as Config | void
        if (stored && config.theme !== initial.theme && stored.theme !== config.theme) {
          // 主进程在回读前已切换原生窗口主题，写盘失败时用磁盘上的主题还原。
          await window.ttmux.config.save({theme:stored.theme})
        }
        if (!stored || changes.some(([key, value]) => stored[key as keyof Config] !== value)) {
          throw new Error('设置未写入')
        }
      }
      const nextTheme = config.theme === 'dark' ? 'dark' : 'light'
      if (nextTheme !== theme) setTheme(nextTheme)
      window.dispatchEvent(new CustomEvent('ttmux:config-updated', { detail: config }))
      onClose()
    } catch {
      setError('保存失败，修改已保留。请重试。')
    } finally {
      setSaving(false)
    }
  }

  const link = (text:string,target:SettingsDestination) => <button type="button" className="settings-destination"
    onClick={()=>onNavigate({target,settingsTitle:text})}>{text}</button>
  const extras = (children:React.ReactNode) => <details className="settings-extra" open={advanced}
    onToggle={e => setAdvanced(e.currentTarget.open)}><summary>更多设置</summary>{children}</details>
  return <dialog ref={dialogRef} aria-label="设置与更新" className="settings-dialog" data-dark={(initial ? config.theme : theme) === 'dark'}
    onCancel={e => { e.preventDefault(); if (!saving) onClose() }}
    onClick={e => {
      if (e.target !== e.currentTarget || saving) return
      const box = e.currentTarget.getBoundingClientRect()
      if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) onClose()
    }}
    onKeyDown={e => {
      if (e.key !== 'Tab') return
      const first = e.currentTarget.querySelector<HTMLButtonElement>('nav button')
      const last = saveRef.current?.disabled ? saveRef.current.previousElementSibling : saveRef.current
      if (e.shiftKey && e.target === first && last instanceof HTMLElement) { e.preventDefault(); last.focus() }
      if (!e.shiftKey && e.target === last) { e.preventDefault(); first?.focus() }
    }}>
      <aside className="settings-rail">
        <div className="settings-brand"><img alt="" src={brandIcon}/>Claude Remote</div><h1>设置与更新</h1>
        <nav aria-label="设置分类">{pageNames.map((name,i) => <button key={name} aria-current={page === name ? 'page' : undefined}
          onClick={()=>{if(detailTitle)onNavigate();setPage(name);setAdvanced(false)}}><svg viewBox="0 0 24 24" aria-hidden="true"><path d={icons[i]}/></svg>{name}</button>)}</nav>
      </aside>
      <main aria-label={detailTitle||page} className="settings-content">
        <header className="settings-heading">{detailTitle && <button ref={backRef} type="button" className="settings-back" aria-label={'返回'+page} onClick={()=>onNavigate()}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true"><path d="m14 5-7 7 7 7"/></svg>
        </button>}
          <h2>{detailTitle||page}</h2><div className="settings-theme">{(['light','dark'] as const).map(t =>
          <button key={t} disabled={!initial || saving} aria-pressed={config.theme === t} onClick={()=>setConfig({...config,theme:t})}>{t==='light'?'浅色':'深色'}</button>)}</div>
          <button ref={closeRef} type="button" className="settings-close" aria-label="关闭设置" title="关闭设置" disabled={saving} onClick={onClose}>×</button>
        </header>
        {detailTitle ? <div ref={detailRef} className="settings-sync-view"/> : <fieldset key={page} className="settings-fields" disabled={!initial || saving}>
        {page==='工作台' && <>
          <Section title="终端">
            <Field label="字体">
              <select
                value={config.fontFamily}
                onChange={e => setConfig({ ...config, fontFamily: e.target.value })}
                className="w-full bg-surface text-text-primary px-3 py-1.5 rounded-lg border border-border-subtle focus:border-accent outline-none text-sm cursor-pointer"
              >
                <option value='"Cascadia Code", "Microsoft YaHei", Consolas, monospace'>Cascadia Code</option>
                <option value='"Fira Code", "Microsoft YaHei", monospace'>Fira Code</option>
                <option value='"JetBrains Mono", "Microsoft YaHei", monospace'>JetBrains Mono</option>
                <option value='Consolas, "Microsoft YaHei", monospace'>Consolas</option>
                <option value='"Source Code Pro", "Microsoft YaHei", monospace'>Source Code Pro</option>
                <option value='"Inconsolata", "Microsoft YaHei", monospace'>Inconsolata</option>
                <option value='"Hack", "Microsoft YaHei", monospace'>Hack</option>
                <option value='"IBM Plex Mono", "Microsoft YaHei", monospace'>IBM Plex Mono</option>
                <option value='"Menlo", "Microsoft YaHei", monospace'>Menlo</option>
                <option value='"Monaco", "Microsoft YaHei", monospace'>Monaco</option>
              </select>
            </Field>
            <Field label="字号">
              <input
                type="number"
                min="8"
                max="32"
                value={config.fontSize}
                onChange={e => setConfig({ ...config, fontSize: parseInt(e.target.value) })}
                className="w-24 bg-surface text-text-primary px-3 py-1.5 rounded-lg border border-border-subtle focus:border-accent outline-none text-sm"
              />
            </Field>
            <Field label="默认终端">
              <select
                value={config.shell}
                onChange={e => setConfig({ ...config, shell: e.target.value })}
                className="bg-surface text-text-primary px-3 py-1.5 rounded-lg border border-border-subtle outline-none text-sm cursor-pointer"
              >
                <option value="auto">系统默认</option>
                {mac ? <><option value="/bin/zsh">Zsh</option><option value="/bin/bash">Bash</option></> : <>
                <option value="pwsh">PowerShell 7+</option>
                <option value="powershell">Windows PowerShell</option>
                <option value="cmd">命令提示符</option></>}
              </select>
            </Field>
          </Section>
          <Section title="会话模式">
            <Toggle
              label="完成后自动折叠思考与工作细节"
              description="任务执行中实时展示思考与工具流水线，完成后自动收拢为单行摘要，可随时手动展开"
              value={config.autoCollapseWorkDetails !== false}
              onChange={v => setConfig({ ...config, autoCollapseWorkDetails: v })}
            />
          </Section>
          <Section title="快捷键">
            <Field label="显示或隐藏工作台"><button onClick={()=>setAdvanced(true)}>{hotkeyInput || '未设置'}</button></Field>
            <Field label="终端专注模式"><span>{mac ? '⌥ Return' : 'Alt + Enter'}</span></Field>
          </Section>
          {extras(<>
            <Field label="新建会话时">
              <select aria-label="新建会话时" value={config.newSessionClaude || 'ask'} className="bg-surface rounded-md px-2 py-1"
                onChange={e => setConfig({ ...config, newSessionClaude: e.target.value as Config['newSessionClaude'] })}>
                <option value="ask">每次询问</option><option value="always">打开远端 Claude</option><option value="never">仅打开终端</option>
              </select>
            </Field>
            <Field label="行高">
              <input
                type="number"
                min="1.0"
                max="2.0"
                step="0.1"
                value={config.lineHeight}
                onChange={e => setConfig({ ...config, lineHeight: parseFloat(e.target.value) })}
                className="w-24 bg-surface text-text-primary px-3 py-1.5 rounded-lg border border-border-subtle focus:border-accent outline-none text-sm"
              />
            </Field>
          <Section title="光标">
            <Field label="光标样式">
              <select
                value={config.cursorStyle}
                onChange={e => setConfig({ ...config, cursorStyle: e.target.value as any })}
                className="bg-surface text-text-primary px-3 py-1.5 rounded-lg border border-border-subtle outline-none text-sm cursor-pointer"
              >
                <option value="block">方块</option>
                <option value="underline">下划线</option>
                <option value="bar">竖线</option>
              </select>
            </Field>
            <Toggle
              label="光标闪烁"
              value={config.cursorBlink}
              onChange={v => setConfig({ ...config, cursorBlink: v })}
            />
          </Section>
          <Section title="全局热键">
            <Field label="呼出/收回主窗口">
              <div className="flex items-center gap-2">
                <input
                  type="text"
                  value={hotkeyInput}
                  onChange={e => setHotkeyInput(e.target.value)}
                  placeholder="Alt+Space（留空 = 关闭）"
                  className="flex-1 bg-surface text-text-primary px-3 py-1.5 rounded-lg border border-border-subtle outline-none text-sm placeholder-text-placeholder"
                />
                <button
                  onClick={async () => {
                    setHotkeyMsg('注册中...')
                    try {
                      const r = await (window as any).ttmux?.hotkey?.set(hotkeyInput.trim())
                      if (r?.ok) {
                        setHotkeyMsg(hotkeyInput.trim() ? `✓ 已生效：${r.accelerator}` : '✓ 已关闭')
                      } else {
                        setHotkeyMsg(`✗ ${r?.error || '注册失败'}`)
                      }
                    } catch (e: any) {
                      setHotkeyMsg(`✗ ${e?.message || '注册失败'}`)
                    }
                    setTimeout(() => setHotkeyMsg(''), 5000)
                  }}
                  className="px-3 py-1.5 text-xs bg-accent text-white rounded-lg hover:opacity-90"
                >应用</button>
              </div>
            </Field>
            {hotkeyMsg && (
              <div className={`text-[10px] px-1 mt-1 ${hotkeyMsg.startsWith('✗') ? 'text-red-400' : 'text-green-400'}`}>
                {hotkeyMsg}
              </div>
            )}
            <div className="text-[10px] text-text-placeholder px-1 mt-1">
              全局热键为系统独占，若被输入法/截图工具占用会注册失败并提示。需含修饰键，如 Alt+Space、Ctrl+Shift+Backquote。
            </div>
          </Section>
          </>)}
        </>}
        {page==='连接与同步' && <>
          <AdvisorSettings key={usageHost} host={usageHost}/>
          <RemoteRelaySettings key={'conn-'+usageHost} host={usageHost}/>
          <Section title="远端连接">
            <Field label="SSH 主机" description="使用本机 SSH 配置">{link('管理主机','hosts')}</Field>
            <Field label="连接诊断" description="验证 SSH、远端目录与 Claude 登录">{link('检查连接','diagnostics')}</Field>
          </Section>
          <Section title="目录与后台同步">
            <div className="settings-line settings-workspace-line">
              <div className="settings-workspace-head">
                <div>
                  <span>Claude 工作区路径</span>
                  <small>绑定后，在会话中点击「+ → 选择工作区」可直接打开该目录</small>
                </div>
                {config.claudeWorkspacePath?.trim() && (
                  <span className="settings-workspace-badge">
                    {config.claudeWorkspaceScope === 'local' ? '本机目录' : '远端目录'}
                  </span>
                )}
              </div>
              <div className="settings-workspace-controls">
                <input
                  type="text"
                  aria-label="Claude 工作区路径"
                  placeholder="如 /workspace/claude 或本机目录路径"
                  value={config.claudeWorkspacePath || ''}
                  onChange={e => {
                    const next = e.target.value
                    const trimmed = next.trim()
                    const inferredScope: 'remote' | 'local' | '' = !trimmed
                      ? ''
                      : /^\/(?:workspace|opt\/claude-code\/workspace)(?:\/|$)/.test(trimmed)
                        ? 'remote'
                        : (config.claudeWorkspaceScope || '')
                    setConfig(s => ({ ...s, claudeWorkspacePath: next, claudeWorkspaceScope: inferredScope }))
                  }}
                />
                <div className="settings-workspace-btns">
                  <button
                    type="button"
                    disabled={browsingRemote || !browseHost}
                    title={browseHost ? `从 ${browseHost} 浏览远端目录` : '请先选择或配置 SSH 主机'}
                    onClick={() => void openRemoteWorkspaceBrowser()}
                  >
                    {browsingRemote ? '读取中…' : '浏览远端…'}
                  </button>
                  <button type="button" onClick={() => void pickLocalWorkspace()}>选择本机…</button>
                  {config.claudeWorkspacePath && (
                    <button
                      type="button"
                      onClick={() => {
                        setRemoteFolder(null)
                        setWorkspaceBrowseErr('')
                        setConfig(s => ({ ...s, claudeWorkspacePath: '', claudeWorkspaceScope: '' }))
                      }}
                    >
                      清除
                    </button>
                  )}
                </div>
              </div>
              {workspaceBrowseErr && <div role="alert" className="settings-workspace-err">{workspaceBrowseErr}</div>}
              {remoteFolder && (
                <div className="settings-remote-browser">
                  <div className="settings-remote-browser-head">
                    <code title={remoteFolder.path}>{formatRemoteDisplay(remoteFolder.path)}</code>
                    <div className="settings-workspace-btns"><span className="dialog-action-group">
                      <button type="button" onClick={() => setRemoteFolder(null)}>取消</button>
                      <button
                        type="button"
                        disabled={browsingRemote}
                        className="settings-workspace-primary"
                        onClick={() => {
                          setConfig(s => ({
                            ...s,
                            claudeWorkspacePath: formatRemoteDisplay(remoteFolder.path),
                            claudeWorkspaceScope: 'remote',
                          }))
                          setRemoteFolder(null)
                          setWorkspaceBrowseErr('')
                        }}
                      >
                        选定此目录
                      </button></span>
                    </div>
                  </div>
                  <div className="settings-remote-browser-list">
                    {remoteFolder.parent && remoteFolder.parent !== remoteFolder.path && (
                      <button
                        type="button"
                        disabled={browsingRemote}
                        onClick={() => void openRemoteWorkspaceBrowser(remoteFolder.parent)}
                      >
                        ..（上一级）
                      </button>
                    )}
                    {remoteFolder.children.map(name => {
                      const nextPath = remoteFolder.path.replace(/\/$/, '') + '/' + name
                      return (
                        <button
                          key={nextPath}
                          type="button"
                          disabled={browsingRemote}
                          onClick={() => void openRemoteWorkspaceBrowser(nextPath)}
                        >
                          <FileEntryLabel name={name} kind="dir"/>
                        </button>
                      )
                    })}
                    {remoteFolder.files.map(name=><div key={name} className="directory-file"><FileEntryLabel name={name}/></div>)}
                    {!remoteFolder.children.length && !remoteFolder.files.length && <span className="settings-remote-empty">空目录</span>}
                  </div>
                </div>
              )}
            </div>
            <Field label="已绑定目录" description="按 Claude 会话记住本机与远端目录">{link('查看目录','directories')}</Field>
            <Field label="后台同步任务" description="查看各目录的方向、运行状态和最近错误">{link('查看后台同步','background')}</Field>
          </Section>
          {!mac && extras(<Section title="Claude Remote 程序路径">
            <div className="flex items-center gap-3"><code className="flex-1 break-all">{config.ttmuxExecutable || '当前安装的 Claude Remote'}</code>
            <button onClick={async()=>{const path=await window.ttmux.workbench.executable();if(path)setConfig(s=>({...s,ttmuxExecutable:path}))}}>选择程序…</button>
            {config.ttmuxExecutable && <button onClick={()=>setConfig(s=>({...s,ttmuxExecutable:''}))}>恢复默认</button>}</div>
          </Section>)}
        </>}
        {page==='通知与额度' && <>
          <Section title="悬浮球">
            <Toggle label="显示悬浮球" description="立即生效，下次启动时沿用" value={ballVisible}
              disabled={changingBall} onChange={changeBallVisibility}/>
            <Field label="显示样式"><select aria-label="显示样式" value={config.ballShape || 'A'} onChange={e=>setConfig({...config,ballShape:e.target.value as 'A'|'B'})}>
              <option value="A">水位玻璃球</option><option value="B">环形</option></select></Field>
            <Field label="悬停显示额度" description="远端 Claude、Antigravity、ChatGPT / Codex">远端 Claude 显示当前会话回传</Field>
            <Field label="额度来源" description="查看各来源的登录状态与最近回传"><button disabled={!ballVisible} title={ballVisible ? undefined : '开启悬浮球后可查看来源'} onClick={()=>{
              const channel=new BroadcastChannel('ttmux-ball-sources');channel.postMessage('open');channel.close()
            }}>查看来源</button></Field>
          </Section>
          <TokenActivityPanel key={usageHost+'|'+(usageSession||'')} host={usageHost} sid={usageSession}/>
          <Section title="远端 Claude 账户额度">
            <StatusQuotas {...(remoteQuota??{host:'',pty:null,connected:false})} showReload/>
          </Section>
          <RemoteRelaySettings key={'quota-'+usageHost} host={usageHost}/>
          <Section title="桌面通知">
            <Toggle label="任务完成与终端提醒" value={config.enableNotifications} onChange={v=>setConfig({...config,enableNotifications:v})}/>
            <Toggle label="免打扰" value={!!config.ballDoNotDisturb} onChange={v=>setConfig({...config,ballDoNotDisturb:v})}/>
            {config.ballDoNotDisturb && <Field label="免打扰时段" description="留空即全天生效"><div className="settings-times">
              <input type="time" aria-label="开始时间" value={config.ballDndStart || ''} onChange={e=>setConfig({...config,ballDndStart:e.target.value})}/>
              至<input type="time" aria-label="结束时间" value={config.ballDndEnd || ''} onChange={e=>setConfig({...config,ballDndEnd:e.target.value})}/>
            </div></Field>}
          </Section>
          {extras(<><Toggle label="通知声音" value={config.notificationSound} onChange={v=>setConfig({...config,notificationSound:v})}/>
            <Toggle label="鼠标穿透" value={!!config.ballClickThrough} onChange={v=>setConfig({...config,ballClickThrough:v})}/>
            <Field label="球体大小">
              <select
                value={config.ballSize || 64}
                onChange={e => setConfig({ ...config, ballSize: Number(e.target.value) as 64 | 96 | 128 })}
                className="w-full bg-surface text-text-primary px-3 py-1.5 rounded-lg border border-border-subtle outline-none text-sm"
              >
                <option value={64}>64 px（默认）</option>
                <option value={96}>96 px</option>
                <option value={128}>128 px</option>
              </select>
            </Field>
          <Section title="Antigravity 额度">
            {!mac && <button disabled={configuringQuota} onClick={async()=>{setConfiguringQuota(true);setQuotaStatus('正在读取 Google 发布清单…');try{await window.ttmux.workbench.installQuotaProvider();setQuotaStatus('已完成配置，可在悬浮球查看已登录账户的额度')}catch(e){setQuotaStatus(String(e))}finally{setConfiguringQuota(false)}}}>配置官方额度客户端…</button>}
            <p role="status">{mac ? '可读取已安装且已登录的 agy 客户端。' : quotaStatus || '已安装 agy 时会自动读取。此按钮从 Google 下载并校验当前用户使用的客户端。'}</p>
          </Section>
          </>)}
        </>}
        {page==='更新' && <>
          <Section title="关于 Claude Remote">
            <ClientUpdateCard/>
          </Section>
          <Section title="远端环境">
            <Field label="Claude Code" description="升级前检查活跃任务并备份项目与会话">{link('检查版本','version')}</Field>
            <Field label="升级记录" description="查看备份、重建和验证结果">{link('查看进度','upgrade')}</Field>
          </Section>
        </>}
        </fieldset>}
        <footer className="settings-actions">
          {error && <span role="alert">{error}</span>}
          <span className="dialog-action-group"><button type="button" disabled={saving} onClick={onClose}>取消</button>
          <button ref={saveRef} type="button" disabled={!initial} aria-disabled={!initial || saving} onClick={save}>{saving ? '正在保存…' : '保存'}</button></span>
        </footer>
      </main>
  </dialog>
}

function Section({ title, children }: { title:string; children:React.ReactNode }) {
  return <section><h3>{title}</h3><div className="settings-group">{children}</div></section>
}
function Field({label,description,children}:{label:string;description?:string;children:React.ReactNode}){
  return <div className="settings-line"><div>{label}{description && <small>{description}</small>}</div><div className="settings-control">{children}</div></div>
}
function Toggle({label,description,value,disabled,onChange}:{label:string;description?:string;value:boolean;disabled?:boolean;onChange:(v:boolean)=>void}){
  return <Field label={label} description={description}><button type="button" role="switch" className="settings-switch"
    aria-label={label} aria-checked={value} disabled={disabled} onClick={()=>onChange(!value)}/></Field>
}
