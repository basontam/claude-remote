import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  buildSlashCatalog,
  filterSkills,
  filterSlashCommands,
  SKILL_SOURCE_LABELS,
  SLASH_CATEGORY_LABELS,
  type RemoteCommandCatalog,
  type RemoteSkillEntry,
  type SlashBehavior,
  type SlashCategory,
  type SlashCommandEntry,
} from '../../shared/composerCommands'

export interface SlashItem {
  kind: 'slash'
  command: string
  insert: string
  description: string
  behavior: SlashBehavior
  category: SlashCategory
  badge?: string
  entry: SlashCommandEntry
}

export interface SkillMentionItem {
  kind: 'skill'
  skill: RemoteSkillEntry
}

export interface FileMentionItem {
  kind: 'file'
  path: string
  fullPath: string
}

export type CompletionItem = SlashItem | SkillMentionItem | FileMentionItem

export function detectCompletionQuery(draft: string): { mode: 'slash' | 'at'; query: string; start: number } | null {
  if (!draft) return null
  if (!draft.includes('\n') && draft.startsWith('/')) {
    const firstSpace = draft.indexOf(' ')
    if (firstSpace < 0) {
      return { mode: 'slash', query: draft.slice(1).toLowerCase(), start: 0 }
    }
  }
  const match = /(?:^|\s)@([^\s@]{0,80})$/.exec(draft)
  if (match) {
    const start = draft.length - match[1].length - 1
    return { mode: 'at', query: match[1], start }
  }
  return null
}

interface Props {
  draft: string
  pty: number | null
  connected: boolean
  managed: boolean
  dismissed?: boolean
  remoteCatalog?: RemoteCommandCatalog
  loadingCatalog?: boolean
  onRefreshCatalog?: () => void
  activeIndex: number
  onIndexChange: (index: number) => void
  onItemsChange: (items: CompletionItem[]) => void
  onSelect: (item: CompletionItem, queryStart: number) => void
}

export default function ComposerCompletion({
  draft,
  pty,
  connected,
  managed,
  dismissed = false,
  remoteCatalog,
  loadingCatalog = false,
  onRefreshCatalog,
  activeIndex,
  onIndexChange,
  onItemsChange,
  onSelect,
}: Props) {
  const detected = useMemo(() => (managed && !dismissed ? detectCompletionQuery(draft) : null), [managed, dismissed, draft])
  const [fileItems, setFileItems] = useState<FileMentionItem[]>([])
  const [loadingFiles, setLoadingFiles] = useState(false)
  const dirCache = useRef<{ pty: number; key: string; root: string } | null>(null)
  const reqRef = useRef('')
  const listRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    dirCache.current = null
  }, [pty, connected])

  useEffect(() => {
    if (pty == null || !window.ttmux?.remote?.onDirectoryChanged) return
    return window.ttmux.remote.onDirectoryChanged(changedId => {
      if (changedId === pty) dirCache.current = null
    })
  }, [pty])

  useEffect(() => {
    if (!detected || detected.mode !== 'at' || !connected || pty == null) {
      setFileItems([])
      setLoadingFiles(false)
      return
    }
    const cleanQuery = detected.query.replace(/^\/+|\/+$/g, '')
    if (!cleanQuery || cleanQuery.includes('..') || /[\\\x00-\x1f]/.test(cleanQuery)) {
      setFileItems([])
      setLoadingFiles(false)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void (async () => {
        setLoadingFiles(true)
        try {
          let dir = dirCache.current?.pty === pty ? dirCache.current : null
          if (!dir) {
            const info = await window.ttmux.remote.directory(pty)
            if (cancelled || !info?.root || info.loginFallback) {
              setFileItems([])
              return
            }
            dir = { pty, key: info.key, root: info.root }
            dirCache.current = dir
          }
          if (reqRef.current) void window.ttmux.remote.cancel(reqRef.current)
          const token = (reqRef.current = crypto.randomUUID())
          const found = await window.ttmux.remote.files(pty, dir.key, token, 'search', cleanQuery)
          if (cancelled || reqRef.current !== token) return
          const paths: string[] = Array.isArray(found?.matches)
            ? found.matches
            : Array.isArray(found?.paths)
              ? found.paths
              : []
          const root = dir.root.replace(/\/+$/, '')
          setFileItems(
            paths.slice(0, 12).map(rel => {
              const clean = rel.replace(/^\/+/, '')
              return { kind: 'file', path: clean, fullPath: root + '/' + clean }
            }),
          )
        } catch {
          dirCache.current = null
          if (!cancelled) setFileItems([])
        } finally {
          if (!cancelled) setLoadingFiles(false)
        }
      })()
    }, 200)
    return () => {
      cancelled = true
      clearTimeout(timer)
      if (reqRef.current) {
        void window.ttmux.remote.cancel(reqRef.current)
        reqRef.current = ''
      }
    }
  }, [detected?.mode, detected?.query, connected, pty])

  const slashCatalog = useMemo(() => buildSlashCatalog(remoteCatalog), [remoteCatalog])

  const items: CompletionItem[] = useMemo(() => {
    if (!detected) return []
    if (detected.mode === 'slash') {
      return filterSlashCommands(slashCatalog, detected.query, 48).map(entry => ({
        kind: 'slash',
        command: entry.command,
        insert: entry.insert,
        description: entry.description,
        behavior: entry.behavior,
        category: entry.category,
        badge: entry.badge,
        entry,
      }))
    }
    const matchedSkills: SkillMentionItem[] = filterSkills(remoteCatalog?.skills ?? [], detected.query, 24).map(skill => ({
      kind: 'skill',
      skill,
    }))
    return [...matchedSkills, ...fileItems]
  }, [detected, slashCatalog, remoteCatalog?.skills, fileItems])

  useEffect(() => {
    onItemsChange(items)
    if (activeIndex >= items.length) onIndexChange(0)
  }, [items, activeIndex, onIndexChange, onItemsChange])

  useEffect(() => {
    const activeEl = listRef.current?.querySelector<HTMLElement>('[data-active="true"]')
    activeEl?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, items.length])

  if (!detected) return null
  const showEmptyAt = detected.mode === 'at' && items.length === 0 && !loadingFiles && !loadingCatalog && detected.query === ''
  if (items.length === 0 && !loadingFiles && !loadingCatalog && !showEmptyAt) return null

  const groupSlash = detected.mode === 'slash' && !detected.query
  const hasSkills = items.some(item => item.kind === 'skill')
  const hasFiles = items.some(item => item.kind === 'file')
  let refreshShown = false

  const renderRefresh = () => {
    if (!onRefreshCatalog || refreshShown) return null
    refreshShown = true
    return (
      <span
        role="button"
        tabIndex={-1}
        className="composer-completion-refresh"
        onMouseDown={e => {
          e.preventDefault()
          e.stopPropagation()
          onRefreshCatalog()
        }}
      >
        {loadingCatalog ? '刷新中…' : '刷新远端技能'}
      </span>
    )
  }

  return (
    <div
      ref={listRef}
      className="composer-completion"
      role="listbox"
      aria-label={detected.mode === 'slash' ? '斜杠命令与技能' : '技能与远端文件引用'}
    >
      {loadingCatalog && items.length === 0 && (
        <div className="composer-completion-empty">正在读取远端技能与命令…</div>
      )}
      {showEmptyAt && (
        <div className="composer-completion-empty">
          未检测到远端技能；继续输入路径关键词可搜索远端文件
          {onRefreshCatalog && <>　{renderRefresh()}</>}
        </div>
      )}
      {items.map((item, idx) => {
        const prev = idx > 0 ? items[idx - 1] : undefined
        let header: React.ReactNode = null
        if (groupSlash && item.kind === 'slash' && (prev?.kind !== 'slash' || prev.category !== item.category)) {
          header = (
            <div className="composer-completion-group" key={'grp:' + item.category}>
              <span>{SLASH_CATEGORY_LABELS[item.category]}</span>
              {(item.category === 'skill' || (item.category === 'common' && !(remoteCatalog?.skills?.length))) && renderRefresh()}
            </div>
          )
        } else if (detected.mode === 'at') {
          if (item.kind === 'skill' && prev?.kind !== 'skill') {
            header = (
              <div className="composer-completion-group" key="grp:skills">
                <span>技能（Skills）</span>
                {renderRefresh()}
              </div>
            )
          } else if (item.kind === 'file' && prev?.kind !== 'file') {
            header = (
              <div className="composer-completion-group" key="grp:files">
                <span>远端文件</span>
              </div>
            )
          }
        }

        const key =
          item.kind === 'slash'
            ? 's:' + item.command
            : item.kind === 'skill'
              ? 'k:' + item.skill.command
              : 'f:' + item.path

        return (
          <React.Fragment key={key}>
            {header}
            <button
              type="button"
              role="option"
              aria-selected={idx === activeIndex}
              data-active={idx === activeIndex || undefined}
              onMouseEnter={() => onIndexChange(idx)}
              onMouseDown={e => {
                e.preventDefault()
                onSelect(item, detected.start)
              }}
            >
              <span className="composer-completion-main">
                <code>
                  {item.kind === 'slash'
                    ? item.command
                    : item.kind === 'skill'
                      ? '✦ ' + item.skill.name
                      : '@' + item.path}
                </code>
                {item.kind === 'slash' && item.badge && (
                  <em className="composer-completion-badge" data-behavior={item.category === 'skill' ? 'skill' : item.behavior}>
                    {item.badge}
                  </em>
                )}
                {item.kind === 'skill' && (
                  <em className="composer-completion-badge" data-behavior="skill">
                    {item.skill.plugin || SKILL_SOURCE_LABELS[item.skill.source]}
                  </em>
                )}
              </span>
              <span className="composer-completion-desc">
                {item.kind === 'slash'
                  ? item.description
                  : item.kind === 'skill'
                    ? item.skill.description || '调用远端技能'
                    : '引用远端文件'}
              </span>
            </button>
          </React.Fragment>
        )
      })}
      {detected.mode === 'at' && loadingFiles && !hasFiles && (
        <div className="composer-completion-empty">正在搜索远端文件…</div>
      )}
      {detected.mode === 'at' && detected.query === '' && hasSkills && (
        <div className="composer-completion-hint">输入关键词可筛选技能并同时搜索远端文件</div>
      )}
    </div>
  )
}
