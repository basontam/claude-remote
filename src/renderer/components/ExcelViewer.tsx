import React, { useEffect, useState } from 'react'
import * as XLSX from 'xlsx'

interface Props {
  filePath: string
}

interface SheetData {
  name: string
  rows: any[][]
  cols: number
  rowCount: number
}

export default function ExcelViewer({ filePath }: Props) {
  const [sheets, setSheets] = useState<SheetData[]>([])
  const [activeSheet, setActiveSheet] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string>('')
  const [maxRows, setMaxRows] = useState(200)  // 分页：默认显示 200 行

  useEffect(() => {
    setLoading(true)
    setError('')
    setMaxRows(200)
    ;(async () => {
      try {
        const buf = await window.ttmux?.fs?.readFileBuffer(filePath)
        if (!buf) throw new Error('无法读取文件')
        const wb = XLSX.read(buf, { type: 'array', cellDates: true })
        const result: SheetData[] = []
        for (const name of wb.SheetNames) {
          const sheet = wb.Sheets[name]
          const json: any[][] = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' })
          const cols = Math.max(0, ...json.map(r => r.length))
          result.push({ name, rows: json, cols, rowCount: json.length })
        }
        setSheets(result)
        setActiveSheet(0)
      } catch {
        setError('无法预览表格，请确认文件格式或用表格应用打开。')
      } finally {
        setLoading(false)
      }
    })()
  }, [filePath])

  if (loading) return <div className="p-4 text-text-muted text-sm" role="status">正在读取表格…</div>
  if (error) return <div className="p-4 text-text-primary text-sm" role="alert">{error}</div>
  if (sheets.length === 0) return <div className="p-4 text-text-muted text-sm">没有可预览的工作表</div>

  const sheet = sheets[activeSheet]
  if (sheet.rowCount === 0 && sheets.length === 1) return <div className="p-4 text-text-muted text-sm">工作表为空</div>
  const visibleRows = sheet.rows.slice(0, maxRows)
  const hasMore = sheet.rowCount > maxRows

  return (
    <div className="sheet-view h-full flex flex-col bg-term-bg">
      {/* 工作表标签栏 */}
      {sheets.length > 1 && (
        <div className="sheet-tabs flex items-center gap-1 px-2 py-1 border-b border-border-subtle bg-sidebar-bg overflow-x-auto flex-shrink-0">
          {sheets.map((s, i) => (
            <button
              key={s.name}
              aria-pressed={i===activeSheet}
              title={s.name+' · '+s.rowCount+' 行'}
              onClick={() => { setActiveSheet(i); setMaxRows(200) }}
              className={`px-2.5 py-1 text-xs rounded whitespace-nowrap ${
                i === activeSheet ? 'bg-sidebar-active text-text-primary' : 'text-text-muted hover:text-text-secondary hover:bg-sidebar-hover'
              }`}
            >{s.name} <span className="text-xs text-text-placeholder">({s.rowCount})</span></button>
          ))}
        </div>
      )}

      {/* 表格 */}
      <div className="flex-1 overflow-auto">
        <table className="text-xs font-mono border-collapse">
          <thead className="sticky top-0 z-10">
            <tr>
              <th className="bg-surface text-text-muted text-xs font-normal w-10 px-2 py-0.5 border border-border-subtle sticky left-0 z-20">#</th>
              {Array.from({ length: sheet.cols }).map((_, ci) => (
                <th key={ci} className="bg-surface text-text-muted text-xs font-medium px-3 py-0.5 border border-border-subtle min-w-[80px]">
                  {colLetter(ci)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row, ri) => (
              <tr key={ri} className="hover:bg-surface/30">
                <td className="bg-sidebar-bg text-text-placeholder text-xs text-center px-2 border border-border-subtle sticky left-0">
                  {ri + 1}
                </td>
                {Array.from({ length: sheet.cols }).map((_, ci) => {
                  const cell = row[ci]
                  return (
                    <td key={ci} className="text-text-secondary px-2 py-0.5 border border-border-subtle whitespace-nowrap max-w-xs overflow-hidden text-ellipsis">
                      {formatCell(cell)}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>

        {hasMore && (
          <div className="text-center p-3 bg-sidebar-bg border-t border-border-subtle">
            <button
              onClick={() => setMaxRows(m => m + 500)}
              className="text-xs text-accent hover:underline"
            >
              已显示 {maxRows} / {sheet.rowCount} 行 · 加载更多
            </button>
          </div>
        )}
      </div>

      {/* 状态栏 */}
      <div className="sheet-stats h-6 flex items-center justify-between px-3 border-t border-border-subtle bg-sidebar-bg text-xs text-text-muted flex-shrink-0">
        <span>{sheet.rowCount} 行 × {sheet.cols} 列</span>
        <span>{sheets.length} 张工作表</span>
      </div>
    </div>
  )
}

function colLetter(idx: number): string {
  let s = ''
  let n = idx
  while (n >= 0) {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  }
  return s
}

function formatCell(v: any): string {
  if (v == null || v === '') return ''
  if (v instanceof Date) return v.toLocaleDateString()
  if (typeof v === 'number') {
    if (Number.isInteger(v)) return String(v)
    return v.toFixed(4).replace(/\.?0+$/, '')
  }
  return String(v)
}


