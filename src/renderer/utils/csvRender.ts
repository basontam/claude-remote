// RFC 4180 兼容的 CSV / TSV 解析器（支持引号转义、字段内逗号/换行）

export interface ParsedCsv {
  headers: string[]
  rows: string[][]
  columnCount: number
  truncated: boolean
  totalRows: number
}

const MAX_TABLE_ROWS = 500

export function parseDelimitedTable(raw: string, delimiter: ',' | '\t' = ','): ParsedCsv | null {
  const input = raw.replace(/\r\n?/g, '\n').trim()
  if (!input) return null

  const records: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true
    } else if (ch === delimiter) {
      row.push(field.trim())
      field = ''
    } else if (ch === '\n') {
      row.push(field.trim())
      field = ''
      if (row.some(cell => cell.length > 0)) {
        records.push(row)
      }
      row = []
    } else {
      field += ch
    }
  }

  row.push(field.trim())
  if (row.some(cell => cell.length > 0)) {
    records.push(row)
  }

  if (records.length < 2) return null
  const columnCount = records.reduce((max, r) => Math.max(max, r.length), 0)
  if (columnCount < 2) return null

  const normalizeRow = (r: string[]) => {
    if (r.length === columnCount) return r
    return [...r, ...Array(columnCount - r.length).fill('')]
  }

  const headers = normalizeRow(records[0])
  const dataRecords = records.slice(1)
  const truncated = dataRecords.length > MAX_TABLE_ROWS
  const rows = (truncated ? dataRecords.slice(0, MAX_TABLE_ROWS) : dataRecords).map(normalizeRow)

  return {
    headers,
    rows,
    columnCount,
    truncated,
    totalRows: dataRecords.length,
  }
}

export function tryParseStructuredJson(code: string): { value: unknown; summary: string } | null {
  const trimmed = code.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed === null || typeof parsed !== 'object') return null
    if (Array.isArray(parsed)) {
      return { value: parsed, summary: `数组 · ${parsed.length} 项` }
    }
    const keys = Object.keys(parsed as Record<string, unknown>)
    return { value: parsed, summary: `对象 · ${keys.length} 键` }
  } catch {
    return null
  }
}
