import React, { useState, useEffect, useCallback } from 'react'

interface GitCommit {
  hash: string
  short: string
  message: string
  author: string
  time: string
}

interface GitBranch {
  name: string
  current: boolean
}

interface DiffHunk {
  oldStart: number
  newStart: number
  lines: DiffLine[]
}

interface DiffLine {
  type: 'add' | 'del' | 'ctx'
  content: string
  oldNo?: number
  newNo?: number
}

interface DiffFile {
  path: string
  oldPath?: string
  status: 'modified' | 'added' | 'deleted' | 'renamed'
  hunks: DiffHunk[]
}

type Tab = 'changes' | 'history' | 'branches'

interface Props {
  cwd?: string
}

export default function GitPanel({ cwd }: Props) {
  const [tab, setTab] = useState<Tab>('changes')
  const [diffFiles, setDiffFiles] = useState<DiffFile[]>([])
  const [selectedPath, setSelectedPath] = useState('')
  const [commits, setCommits] = useState<GitCommit[]>([])
  const [branches, setBranches] = useState<GitBranch[]>([])
  const [commitMsg, setCommitMsg] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [statusMsg, setStatusMsg] = useState('')
  // T6：per-file staging —— 记录被勾选要提交的文件。空集合视为"全选"，
  // 保持与改造前"一键提交全部"一致的默认行为，避免用户以为功能变难用了。
  const [checkedPaths, setCheckedPaths] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)

  const toggleChecked = (path: string) => {
    setCheckedPaths(prev => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const allChecked = diffFiles.length > 0 && diffFiles.every(f => checkedPaths.has(f.path))
  const toggleAll = () => {
    setCheckedPaths(allChecked ? new Set() : new Set(diffFiles.map(f => f.path)))
  }
  // 实际要提交的文件：有勾选就用勾选的，没勾选则全部
  const filesToCommit = checkedPaths.size > 0
    ? diffFiles.filter(f => checkedPaths.has(f.path)).map(f => f.path)
    : diffFiles.map(f => f.path)

  // 读取变更
  const loadDiff = useCallback(async () => {
    if (!cwd || !window.ttmux?.fs?.gitDiff) return
    setLoading(true)
    setError('')
    try {
      const output = await window.ttmux.fs.gitDiff(cwd)
      if (!output?.trim()) {
        setDiffFiles([])
      } else {
        const parsed = parseGitDiff(output)
        setDiffFiles(parsed)
        if (parsed.length > 0 && !parsed.find(f => f.path === selectedPath)) {
          setSelectedPath(parsed[0].path)
        }
      }
    } catch (e: any) {
      setError('无法读取 Git 变更。')
    } finally {
      setLoading(false)
    }
  }, [cwd])

  // 读取提交记录
  const loadCommits = useCallback(async () => {
    if (!cwd || !window.ttmux?.fs?.gitLog) return
    try {
      const list = await window.ttmux.fs.gitLog(cwd, 50)
      setCommits(list || [])
    } catch {}
  }, [cwd])

  // 读取分支
  const loadBranches = useCallback(async () => {
    if (!cwd || !window.ttmux?.fs?.gitBranchList) return
    try {
      const list = await window.ttmux.fs.gitBranchList(cwd)
      setBranches(list || [])
    } catch {}
  }, [cwd])

  useEffect(() => {
    loadDiff()
    loadCommits()
    loadBranches()
  }, [cwd])

  // 暂存勾选的文件并提交，未勾选时提交全部
  const handleCommit = async () => {
    if (!cwd || !commitMsg.trim()) return
    setStatusMsg('正在提交…')
    try {
      const files = filesToCommit
      if (files.length > 0) {
        const addResult = await window.ttmux?.fs?.gitAdd(cwd, files)
        // gitAdd 失败时不能继续 commit，否则会提交上一次残留的 index 内容
        if (addResult !== true) {
          setStatusMsg(`暂存失败 · ${(addResult as any)?.error || '请检查文件状态'}`)
          setTimeout(() => setStatusMsg(''), 4000)
          return
        }
      }
      const result = await window.ttmux?.fs?.gitCommit(cwd, commitMsg.trim())
      if (result === true) {
        setCommitMsg('')
        setCheckedPaths(new Set())
        setStatusMsg('已提交')
        setTimeout(() => setStatusMsg(''), 2000)
        loadDiff()
        loadCommits()
      } else {
        setStatusMsg(`提交失败 · ${(result as any)?.error || '请检查仓库状态'}`)
        setTimeout(() => setStatusMsg(''), 4000)
      }
    } catch (e: any) {
      setStatusMsg(`提交失败 · ${e.message}`)
      setTimeout(() => setStatusMsg(''), 4000)
    }
  }

  // T6：push / pull
  const handlePush = async () => {
    if (!cwd || busy) return
    setBusy(true)
    setStatusMsg('正在推送…')
    try {
      const r = await window.ttmux?.fs?.gitPush(cwd)
      if (r?.ok) {
        setStatusMsg('已推送')
        setTimeout(() => setStatusMsg(''), 2500)
        loadCommits()
      } else {
        // git 的错误信息可能很长（含 hint），截断显示
        const msg = (r?.error || '请检查远端仓库和网络').split('\n')[0].slice(0, 120)
        setStatusMsg(`操作失败 · ${msg}`)
        setTimeout(() => setStatusMsg(''), 6000)
      }
    } finally {
      setBusy(false)
    }
  }

  const handlePull = async () => {
    if (!cwd || busy) return
    setBusy(true)
    setStatusMsg('正在拉取…')
    try {
      const r = await window.ttmux?.fs?.gitPull(cwd)
      if (r?.ok) {
        setStatusMsg('已拉取')
        setTimeout(() => setStatusMsg(''), 2500)
        loadDiff()
        loadCommits()
        loadBranches()
      } else {
        const msg = (r?.error || '请检查远端仓库和工作区状态').split('\n')[0].slice(0, 120)
        setStatusMsg(`操作失败 · ${msg}`)
        setTimeout(() => setStatusMsg(''), 6000)
      }
    } finally {
      setBusy(false)
    }
  }

  const activeFile = diffFiles.find(f => f.path === selectedPath) || diffFiles[0]

  return (
    <div className="h-full flex flex-col bg-term-bg">
      {/* 标签栏 */}
      <div className="flex items-center border-b border-border-subtle bg-sidebar-bg">
        <TabBtn label="变更" count={diffFiles.length} active={tab === 'changes'} onClick={() => setTab('changes')} />
        <TabBtn label="提交记录" count={commits.length} active={tab === 'history'} onClick={() => setTab('history')} />
        <TabBtn label="分支" count={branches.length} active={tab === 'branches'} onClick={() => setTab('branches')} />
        <div className="flex-1" />
        {/* T6：push / pull 入口（此前只能切到终端手敲） */}
        <button
          onClick={handlePull}
          disabled={busy || !cwd}
          className="text-text-muted hover:text-text-primary p-1 disabled:opacity-30"
          title="仅快进拉取" aria-label="仅快进拉取"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 3v13" /><polyline points="6 11 12 17 18 11" /><line x1="5" y1="21" x2="19" y2="21" />
          </svg>
        </button>
        <button
          onClick={handlePush}
          disabled={busy || !cwd}
          className="text-text-muted hover:text-text-primary p-1 disabled:opacity-30"
          title="推送" aria-label="推送"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 21V8" /><polyline points="6 13 12 7 18 13" /><line x1="5" y1="3" x2="19" y2="3" />
          </svg>
        </button>
        <button onClick={() => { loadDiff(); loadCommits(); loadBranches() }} className="text-text-muted hover:text-text-primary p-1 mr-2" title="刷新 Git 状态" aria-label="刷新 Git 状态">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="23 4 23 10 17 10" /><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" /></svg>
        </button>
      </div>

      {/* push/pull 等操作的状态回显（Changes 之外的 tab 也需要看到） */}
      {statusMsg && tab !== 'changes' && (
        <div className={`px-3 py-1 text-[10px] border-b border-border-subtle ${statusMsg.includes('失败') ? 'text-red-400' : 'text-green-400'}`}>
          {statusMsg}
        </div>
      )}

      {/* 变更页 */}
      {tab === 'changes' && (
        <div className="flex-1 flex flex-col overflow-hidden">
          {/* 提交工具栏 */}
          {diffFiles.length > 0 && (
            <div className="flex items-center gap-1 px-2 py-1.5 border-b border-border-subtle bg-surface">
              <input
                type="text"
                value={commitMsg}
                onChange={e => setCommitMsg(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handleCommit()}
                placeholder="输入提交说明…" aria-label="提交说明"
                className="flex-1 bg-term-bg text-xs text-text-primary px-2 py-1 rounded border border-border-subtle outline-none focus:border-accent"
              />
              <button
                onClick={handleCommit}
                disabled={!commitMsg.trim()}
                className="px-2 py-1 text-[10px] bg-accent text-white rounded hover:opacity-90 disabled:opacity-30"
                title={checkedPaths.size > 0
                  ? `提交勾选的 ${checkedPaths.size} 个文件`
                  : '未勾选任何文件 → 提交全部变更'}
              >
                提交{checkedPaths.size > 0 ? ` (${checkedPaths.size})` : ''}
              </button>
              {statusMsg && (
                <span className={`text-[10px] ml-1 ${statusMsg.includes('失败') ? 'text-red-400' : 'text-green-400'}`}>
                  {statusMsg}
                </span>
              )}
            </div>
          )}

          {/* 支持逐文件勾选 */}
          {diffFiles.length > 0 && (
            <div className="border-b border-border-subtle max-h-32 overflow-y-auto">
              <div className="flex items-center gap-2 px-3 py-1 text-[10px] text-text-muted bg-sidebar-bg sticky top-0">
                <input
                  type="checkbox"
                  checked={allChecked}
                  onChange={toggleAll}
                  className="cursor-pointer"
                  title="全选 / 取消全选"
                />
                <span>{checkedPaths.size > 0 ? `已选 ${checkedPaths.size} / ${diffFiles.length}` : `${diffFiles.length} 个变更（未选 = 全部）`}</span>
              </div>
              {diffFiles.map(f => (
                <div
                  key={f.path}
                  onClick={() => setSelectedPath(f.path)}
                  className={`px-3 py-1 text-xs cursor-pointer flex items-center gap-2 ${
                    f.path === selectedPath ? 'bg-sidebar-active text-text-primary' : 'text-text-secondary hover:bg-sidebar-hover'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checkedPaths.has(f.path)}
                    onChange={() => toggleChecked(f.path)}
                    onClick={e => e.stopPropagation()}
                    className="cursor-pointer flex-shrink-0"
                  />
                  <span className={`w-4 text-center font-mono ${statusColor(f.status)}`}>{statusIcon(f.status)}</span>
                  <span className="truncate flex-1">{f.path}</span>
                  <span className="text-[10px] text-text-muted">{countChanges(f)}</span>
                </div>
              ))}
            </div>
          )}

          {/* 差异内容 */}
          <div className="flex-1 overflow-auto font-mono text-xs">
            {loading && <div className="px-3 py-2 text-xs text-text-muted">正在读取变更…</div>}
            {!loading && diffFiles.length === 0 && <div className="px-3 py-4 text-xs text-text-muted text-center">暂无变更</div>}
            {activeFile?.hunks.map((hunk, hi) => (
              <div key={hi} className="border-b border-border-subtle/50">
                <div className="px-3 py-1 bg-blue-900/20 text-blue-300 text-xs sticky top-0">
                  @@ -{hunk.oldStart} +{hunk.newStart} @@
                </div>
                {hunk.lines.map((line, li) => (
                  <div key={li} className={`flex ${line.type === 'add' ? 'bg-green-900/15 text-green-300' : line.type === 'del' ? 'bg-red-900/15 text-red-300' : 'text-text-muted'}`}>
                    <span className="w-8 text-right pr-1 py-0.5 text-text-placeholder select-none flex-shrink-0">{line.oldNo || ''}</span>
                    <span className="w-8 text-right pr-1 py-0.5 text-text-placeholder select-none flex-shrink-0 border-r border-border-subtle">{line.newNo || ''}</span>
                    <span className="w-4 text-center select-none flex-shrink-0">{line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}</span>
                    <span className="flex-1 whitespace-pre pl-1">{line.content}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 提交记录 */}
      {tab === 'history' && (
        <div className="flex-1 overflow-y-auto">
          {commits.length === 0 && <div className="p-4 text-xs text-text-muted text-center">暂无提交记录</div>}
          {commits.map((c) => (
            <div key={c.hash} className="px-3 py-1.5 border-b border-border-subtle/30 hover:bg-sidebar-hover cursor-default">
              <div className="flex items-center gap-2">
                <span className="text-[10px] text-accent font-mono flex-shrink-0">{c.short}</span>
                <span className="text-xs text-text-primary truncate flex-1">{c.message}</span>
                <span className="text-[10px] text-text-placeholder flex-shrink-0">{c.time}</span>
              </div>
              <div className="text-[10px] text-text-muted mt-0.5 pl-12">{c.author}</div>
            </div>
          ))}
        </div>
      )}

      {/* 分支 */}
      {tab === 'branches' && (
        <div className="flex-1 overflow-y-auto">
          {branches.length === 0 && <div className="p-4 text-xs text-text-muted text-center">未找到分支</div>}
          {branches.map((b) => (
            <div key={b.name} className={`px-3 py-1.5 border-b border-border-subtle/30 flex items-center gap-2 ${b.current ? 'bg-green-900/10' : 'hover:bg-sidebar-hover'}`}>
              {b.current && <span className="text-green-400 text-xs">●</span>}
              <span className={`text-xs ${b.current ? 'text-green-400 font-medium' : 'text-text-secondary'}`}>{b.name}</span>
              {b.current && <span className="text-[10px] text-text-placeholder ml-auto">current</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function TabBtn({ label, count, active, onClick }: { label: string; count?: number; active: boolean; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className={`px-3 py-2 text-xs border-b-2 transition-colors ${
        active ? 'border-accent text-text-primary' : 'border-transparent text-text-muted hover:text-text-secondary'
      }`}
    >
      {label}
      {count != null && count > 0 && <span className="ml-1 text-[10px] opacity-60">({count})</span>}
    </button>
  )
}

// ─── Diff Parser ───
function parseGitDiff(raw: string): DiffFile[] {
  const files: DiffFile[] = []
  const lines = raw.split('\n')
  let current: DiffFile | null = null
  let currentHunk: DiffHunk | null = null
  let oldLineNo = 0
  let newLineNo = 0

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (current) files.push(current)
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/)
      current = { path: m ? m[2] : '', status: 'modified', hunks: [] }
      currentHunk = null
      continue
    }
    if (!current) continue
    if (line.startsWith('new file mode')) current.status = 'added'
    else if (line.startsWith('deleted file mode')) current.status = 'deleted'
    else if (line.startsWith('rename from ')) { current.status = 'renamed'; current.oldPath = line.slice(12) }

    const hunkMatch = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
    if (hunkMatch) {
      currentHunk = { oldStart: parseInt(hunkMatch[1]), newStart: parseInt(hunkMatch[2]), lines: [] }
      current.hunks.push(currentHunk)
      oldLineNo = currentHunk.oldStart
      newLineNo = currentHunk.newStart
      continue
    }
    if (!currentHunk) continue
    if (line.startsWith('+') && !line.startsWith('+++')) {
      currentHunk.lines.push({ type: 'add', content: line.slice(1), newNo: newLineNo++ })
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      currentHunk.lines.push({ type: 'del', content: line.slice(1), oldNo: oldLineNo++ })
    } else if (line.startsWith(' ')) {
      currentHunk.lines.push({ type: 'ctx', content: line.slice(1), oldNo: oldLineNo++, newNo: newLineNo++ })
    }
  }
  if (current) files.push(current)
  return files
}

function statusColor(s: string): string {
  switch (s) { case 'added': return 'text-green-400'; case 'deleted': return 'text-red-400'; case 'renamed': return 'text-yellow-400'; default: return 'text-blue-400' }
}
function statusIcon(s: string): string {
  switch (s) { case 'added': return 'A'; case 'deleted': return 'D'; case 'renamed': return 'R'; default: return 'M' }
}
function countChanges(f: DiffFile): string {
  let adds = 0, dels = 0
  for (const h of f.hunks) for (const l of h.lines) { if (l.type === 'add') adds++; else if (l.type === 'del') dels++ }
  return `+${adds} -${dels}`
}
