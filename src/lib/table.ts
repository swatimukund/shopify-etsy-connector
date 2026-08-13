/**
 * lib/table.ts — render rows as an aligned text table.
 *
 * Shared by db/inspect.ts and the Phase 1 listing scripts. Column widths come
 * from the widest value actually present, so output stays compact when the
 * data is small instead of padding to fixed guesses.
 */

export interface TableOptions {
  /** Truncate any cell longer than this. Keeps a raw payload or a long product
   *  title from exploding the table to a thousand columns wide. */
  maxCell?: number
  /** Left margin, so tables sit inside a console section. */
  indent?: string
}

/** SQLite and JSON both produce nulls; show them as a dot, not "null". */
function cell(value: unknown, maxCell: number): string {
  if (value === null || value === undefined) return '·'
  const text = String(value).replace(/\s+/g, ' ')
  return text.length > maxCell ? `${text.slice(0, maxCell - 1)}…` : text
}

export function renderTable(
  rows: Array<Record<string, unknown>>,
  options: TableOptions = {},
): string {
  const maxCell = options.maxCell ?? 48
  const indent = options.indent ?? '    '

  const first = rows[0]
  if (!first) return `${indent}(no rows)`

  const columns = Object.keys(first)
  const body = rows.map((row) => columns.map((column) => cell(row[column], maxCell)))

  const widths = columns.map((column, i) =>
    Math.max(column.length, ...body.map((cells) => (cells[i] ?? '').length)),
  )

  const line = (cells: string[]) =>
    indent + cells.map((text, i) => text.padEnd(widths[i] ?? 0)).join('  ')

  return [
    line(columns),
    indent + widths.map((width) => '─'.repeat(width)).join('  '),
    ...body.map(line),
  ].join('\n')
}
