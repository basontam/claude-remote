import type { Root } from 'mdast'
import type { VFile } from 'vfile'

export type BoxBand =
  | { kind: 'columns'; columns: string[][] }
  | { kind: 'table'; rows: string[][] }

// Count dividers, not character offsets. CJK text and symbols often make the
// right edge drift even when the intended columns are unambiguous.
export function parseBoxDiagram(source: string): BoxBand[] | null {
  if (source.length > 64_000 || !/^[┌╭]/.test(source.trimStart())) return null
  const lines = source.trim().split(/\r?\n/).map(line => line.trim())
  if (lines.length < 3 || lines.length > 500 ||
      !/^[┌╭]─+(?:┬─+)*[┐╮]$/.test(lines[0]) ||
      !/^[└╰]─+(?:┴─+)*[┘╯]$/.test(lines[lines.length - 1])) return null

  const bands: BoxBand[] = []
  let start = 0
  for (let end = 1; end < lines.length; end++) {
    const line = lines[end]
    if (line.startsWith('│') && line.endsWith('│') && line.length >= 2) continue
    if (end !== lines.length - 1 && !/^├─+(?:[┬┴┼]─+)*┤$/.test(line)) return null
    const count = lines[start].split(/[┬┼]/).length
    const closingCount = line.split(/[┴┼]/).length
    if (count > 8 || end === start + 1) return null
    const rows = lines.slice(start + 1, end).map(row => row.slice(1, -1).split('│'))
    start = end
    if (count === 1) {
      // A full-width panel may itself contain a compact table with no rules.
      const cells = rows.map(row => row.length === 1 ? row[0].split('|') : row)
      const first = cells.findIndex(row => row.length > 1)
      if (first !== -1) {
        const table = cells.slice(first)
        if (table.length < 2 || table[0].length > 8 ||
            (closingCount !== 1 && closingCount !== table[0].length) ||
            table.some(row => row.length !== table[0].length)) return null
        if (first) bands.push({ kind: 'columns', columns: [rows.slice(0, first).flat()] })
        bands.push({ kind: 'table', rows: table.map(row => row.map(cell => cell.trim())) })
        continue
      }
    }
    if (count !== closingCount || rows.some(row => row.length !== count)) return null
    const columns = Array.from({ length: count }, (_, col) => rows.map(row => row[col].trimEnd()))
    bands.push({ kind: 'columns', columns })
  }
  if (bands.length === 1 && bands[0].kind === 'columns' && bands[0].columns.length === 1) return null
  const width = lines[0].split('┬').length
  if (width > 1 && bands.length > 1 && bands.every(band =>
    band.kind === 'columns' && band.columns.length === width && band.columns.every(col => col.length === 1))) {
    const rows = bands.flatMap(band => band.kind === 'columns' ? [band.columns.map(col => col[0].trim())] : [])
    return [{ kind: 'table', rows }]
  }
  return bands
}

// A standalone, unfenced diagram is otherwise rendered as a single paragraph.
export function remarkBoxDiagrams() {
  return (tree: Root, file: VFile) => {
    if (typeof file.value !== 'string' || !/[┌╭]/.test(file.value)) return
    for (const [index, node] of tree.children.entries()) {
      if (node.type !== 'paragraph' || !node.position) continue
      const raw = file.value.slice(node.position.start.offset, node.position.end.offset)
      if (parseBoxDiagram(raw)) tree.children[index] = { type: 'code', value: raw, position: node.position }
    }
  }
}
