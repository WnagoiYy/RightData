import type { DataField, DataFilter, FilterOperator, ImportMapping, ParsedDataFile } from './types'

export const DATA_TYPES = [
  'VARCHAR',
  'BOOLEAN',
  'INTEGER',
  'BIGINT',
  'DOUBLE',
  'DECIMAL(18,2)',
  'DATE',
  'TIMESTAMP',
  'UUID',
  'JSON',
] as const

export const FILTER_OPERATORS: Array<{ value: FilterOperator; label: string; unary?: boolean; multiple?: boolean }> = [
  { value: 'eq', label: '等于' },
  { value: 'ne', label: '不等于' },
  { value: 'contains', label: '包含' },
  { value: 'starts_with', label: '开头是' },
  { value: 'ends_with', label: '结尾是' },
  { value: 'gt', label: '大于' },
  { value: 'gte', label: '大于等于' },
  { value: 'lt', label: '小于' },
  { value: 'lte', label: '小于等于' },
  { value: 'between', label: '介于', multiple: true },
  { value: 'in', label: '属于', multiple: true },
  { value: 'not_in', label: '不属于', multiple: true },
  { value: 'is_null', label: '为空', unary: true },
  { value: 'is_not_null', label: '不为空', unary: true },
]

export function hasPermission(permissions: string[] | undefined, permission: string): boolean {
  return permissions === undefined || permissions.includes('*') || permissions.includes(permission)
}

export function encodePath(value: string): string {
  return encodeURIComponent(value)
}

export function createIdempotencyKey(prefix: string): string {
  const id = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`
  return `${prefix}-${id}`
}

export type StableOperation = {
  key: string
  snapshot: string
}

const operationKeys = new Map<string, string>()

function stableJson(value: unknown): string {
  const encoded = JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item) || item instanceof Date) return item
    return Object.fromEntries(
      Object.entries(item as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0),
    )
  })
  return encoded ?? String(value)
}

function snapshotHash(value: string): string {
  let first = 0x811c9dc5
  let second = 0x9e3779b9
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    first = Math.imul(first ^ code, 0x01000193)
    second = Math.imul(second ^ code, 0x85ebca6b)
  }
  return `${(first >>> 0).toString(36)}${(second >>> 0).toString(36)}`
}

function operationStorage(): Storage | undefined {
  try {
    return typeof window === 'undefined' ? undefined : window.localStorage
  } catch {
    return undefined
  }
}

/** Reuses one key for an identical pending write without storing its payload. */
export function stableOperation(scope: string, body: unknown): StableOperation {
  const snapshot = `rightdata:idempotency:v1:${scope}:${snapshotHash(stableJson(body))}`
  const storage = operationStorage()
  const existing = operationKeys.get(snapshot) ?? storage?.getItem(snapshot)
  if (existing) {
    operationKeys.set(snapshot, existing)
    return { key: existing, snapshot }
  }
  const key = createIdempotencyKey(scope)
  operationKeys.set(snapshot, key)
  try {
    storage?.setItem(snapshot, key)
  } catch {
    // Memory storage still protects retries for the current session.
  }
  return { key, snapshot }
}

/** Clears a pending key only after the server has confirmed the write. */
export function settleOperation(operation: StableOperation): void {
  operationKeys.delete(operation.snapshot)
  try {
    operationStorage()?.removeItem(operation.snapshot)
  } catch {
    // The in-memory entry has already been cleared.
  }
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  if (typeof error === 'string') return error
  if (error && typeof error === 'object') {
    const value = error as { message?: unknown; code?: unknown }
    if (typeof value.message === 'string') return value.message
    if (typeof value.code === 'string') return value.code
  }
  return '操作失败，请稍后重试'
}

export function formatCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

export function parseEditorValue(value: unknown, field: DataField): unknown {
  if (value === '' && field.nullable) return null
  const type = field.dataType.toUpperCase()
  if (type === 'BOOLEAN') {
    if (value === true || value === 'true' || value === '1') return true
    if (value === false || value === 'false' || value === '0') return false
  }
  if (/^(TINYINT|SMALLINT|INTEGER|UTINYINT|USMALLINT|UINTEGER|REAL|FLOAT|DOUBLE)$/.test(type)) {
    const numeric = Number(value)
    return Number.isNaN(numeric) ? value : numeric
  }
  return value
}

export function stableRowFilter(row: Record<string, unknown>, fields: DataField[]): DataFilter | undefined {
  const keys = fields.filter((field) => field.primaryKey)
  const fallback = fields.filter((field) => field.unique)
  const selected = keys.length ? keys : fallback.slice(0, 1)
  if (!selected.length || selected.some((field) => row[field.name] === undefined)) return undefined
  if (selected.length === 1) {
    return { field: selected[0].name, op: 'eq', value: row[selected[0].name] }
  }
  return {
    logic: 'and',
    rules: selected.map((field) => ({ field: field.name, op: 'eq', value: row[field.name] })),
  }
}

export function coerceFilterValue(raw: string, field?: DataField): unknown {
  if (!field) return raw
  const type = field.dataType.toUpperCase()
  if (type === 'BOOLEAN') return raw === 'true' || raw === '1'
  if (/^(TINYINT|SMALLINT|INTEGER|UTINYINT|USMALLINT|UINTEGER|REAL|FLOAT|DOUBLE)$/.test(type)) {
    const value = Number(raw)
    return Number.isNaN(value) ? raw : value
  }
  return raw
}

function importValue(value: unknown) {
  if (!(value instanceof Date)) return value
  if (Number.isNaN(value.getTime())) throw new Error('文件中包含无效日期')
  const pad = (n: number) => String(n).padStart(2, '0')
  const day = [String(value.getFullYear()).padStart(4, '0'), pad(value.getMonth() + 1), pad(value.getDate())].join('-')
  const time = [value.getHours(), value.getMinutes(), value.getSeconds()].map(pad).join(':')
  const ms = value.getMilliseconds()
  return time === '00:00:00' && !ms ? day : day + ' ' + time + (ms ? '.' + String(ms).padStart(3, '0') : '')
}

// Parse calendar components directly. Local time zones must not shift a business date.
function calendarValue(value: unknown): string | undefined {
  const text = String(value).trim()
  const parts = /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(\d{2}))?$/.exec(text)
    ?? /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?)?$/.exec(
      /^\d{4}\/\d{2}\/\d{2}/.test(text) ? text.replace(/\//g, '-') : text)
  if (!parts) return
  const [, y, m, d, hour, minute, second = '00', fraction = ''] = parts
  const year = Number(y)
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  if (!year || !days[+m] || +d < 1 || +d > days[+m]) return
  const date = [y, m, d].join('-')
  if (!hour) return date
  if (+hour > 23 || +minute > 59 || +second > 59) return
  return date + ' ' + [hour, minute, second].join(':') + fraction
}

// Keep original headers for reading cells. Only suggest SQL-safe target names.
export function importTargetNames(headers: string[]): string[] {
  const valid = /^[\p{L}_][\p{L}\p{Nd}_]*$/u
  const used = new Set(headers.filter(h => valid.test(h)).map(h => h.toLowerCase()))
  return headers.map(header => {
    if (valid.test(header)) return header
    const base = header.replace(/[^\p{L}\p{Nd}_]+/gu, '_').replace(/^_+|_+$/g, '')
      .replace(/^(?=\p{Nd})/u, '_') || '字段'
    let name = base
    for (let i = 2; used.has(name.toLowerCase()); i++) name = base + '_' + i
    used.add(name.toLowerCase())
    return name
  })
}

export function numericType(type: string): boolean {
  return /^(?:U?(?:TINYINT|SMALLINT|INT|INTEGER|BIGINT|HUGEINT)|DOUBLE|FLOAT|REAL|DECIMAL|NUMERIC)\b/i.test(type)
}

export function dateCell(value: unknown, type: string): string | null | undefined {
  if (value == null || String(value).trim() === '') return null
  const normalized = calendarValue(importValue(value))
  if (!normalized) return undefined
  if (type === 'DATE') return normalized.slice(0, 10)
  return normalized.length === 10 ? normalized + ' 00:00:00' : normalized
}

export function inferColumnType(values: unknown[], name = ''): string {
  const nonEmpty = values.map(importValue).filter((value) => value !== null && value !== undefined && value !== '')
  if (!nonEmpty.length) return 'VARCHAR'
  if (nonEmpty.every((value) => typeof value === 'boolean' || /^(true|false)$/i.test(String(value)))) return 'BOOLEAN'
  const identifier = /编号|编码|号码|单号|账号|帐号|工号|流水号|手机|电话|证件|身份证|(?:id|code|_no|number|phone|mobile)$/i.test(name.trim())
    && !/^task_?id$/i.test(name.trim())
  if (!identifier) {
    const dates = nonEmpty.map(value => {
      const text = String(value).trim()
      if (/^\d+$/.test(text) && !/^(19|20|21)/.test(text)) return undefined
      return calendarValue(text)
    })
    // A bad calendar day in a clearly named date column must not silently turn the column into BIGINT.
    const dateField = /日期|时间|账期|date|time|^day$|^task_?id$/i.test(name)
    const dateLike = dateField && dates.some(Boolean) && nonEmpty.every(value =>
      /^(?:\d{8}(?:\d{6})?|\d{4}[-/]\d{2}[-/]\d{2}(?:[ T].+)?)$/.test(String(value).trim()))
    if (dates.every(Boolean) || dateLike) return dates.some(d => d && d.length > 10) ? 'TIMESTAMP' : 'DATE'
  }
  if (nonEmpty.some(value => typeof value === 'string' && /^0\d+$/.test(value))) return 'VARCHAR'
  if (nonEmpty.every((value) => Number.isInteger(typeof value === 'number' ? value : Number(value)))) return 'BIGINT'
  if (nonEmpty.every((value) => !Number.isNaN(Number(value)))) return 'DOUBLE'
  return 'VARCHAR'
}

export function normalizeParsedRows(name: string, sheetName: string, matrix: unknown[][], consume = false): ParsedDataFile {
  if (!matrix.length) throw new Error('文件中没有可导入的数据')
  const rawHeaders = matrix[0]
  if (!rawHeaders?.length) throw new Error('文件缺少表头')
  const headers = rawHeaders.map((value) => String(value ?? '').trim())
  if (headers.some((header) => !header)) throw new Error('表头不能为空')
  const keys = headers.map((header) => header.toLocaleLowerCase())
  if (new Set(keys).size !== keys.length) throw new Error('表头不能重复')
  const rows: unknown[][] = []
  for (let i = 1; i < matrix.length; i++) {
    const row = matrix[i]
    if (row?.some(value => value !== null && value !== undefined && value !== '')) {
      // SheetJS owns these arrays exclusively. Reuse them instead of retaining a second matrix.
      const normalized = consume ? row : new Array<unknown>(headers.length)
      normalized.length = headers.length
      for (let col = 0; col < headers.length; col++) normalized[col] = importValue(row[col] ?? null)
      rows.push(normalized)
    }
  }
  if (!rows.length) throw new Error('文件只有表头，没有数据行')
  return { name, sheetName, headers, rows, inferredTypes: inferImportTypes(headers, rows) }
}

export function inferImportTypes(headers: string[], rows: unknown[][]) {
  return headers.map((header, index) => {
    // Historical reports often introduce new metrics hundreds of rows into the file.
    const sample: unknown[] = []
    let cursor = 0
    while (cursor < rows.length && sample.length < 200) {
      const value = rows[cursor++][index]
      if (value != null && value !== '') sample.push(value)
    }
    const type = inferColumnType(sample, header)
    // Do not truncate times that first occur beyond the inference sample.
    if (type === 'DATE' && rows.some((row, i) => i >= cursor && (calendarValue(row[index])?.length ?? 0) > 10)) {
      return 'TIMESTAMP'
    }
    return type
  })
}

function csvValue(value: unknown): string {
  if (value === null || value === undefined) return '\\N'
  let text: string
  if (value instanceof Date) text = String(importValue(value))
  else if (typeof value === 'object') text = JSON.stringify(value)
  else text = String(value)
  return text === '\\N' || /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function createImportCsv(parsed: ParsedDataFile, mappings: ImportMapping[]): File {
  const selected = mappings.filter((mapping) => mapping.included)
  if (!selected.length) throw new Error('至少需要映射一个字段')
  if (selected.some((mapping) => !mapping.target.trim())) throw new Error('映射后的字段名不能为空')
  const targets = selected.map((mapping) => mapping.target.trim())
  if (new Set(targets.map((target) => target.toLocaleLowerCase())).size !== targets.length) {
    throw new Error('映射后的字段名不能重复')
  }
  const positions = new Map(parsed.headers.map((header, index) => [header, index]))
  const sourceIndexes = selected.map((mapping) => positions.get(mapping.source) ?? -1)
  const dateTypes = selected.map(m => /^(DATE|TIMESTAMP)$/i.test(m.dataType) ? m.dataType.toUpperCase() : '')
  const numeric = selected.map(m => numericType(m.dataType))
  const invalidDates = new Map<string, { count: number; example: string }>()
  const parts: BlobPart[] = []
  const lines = [targets.map(csvValue).join(',')]
  const cells = new Array<string>(sourceIndexes.length)
  let length = lines[0].length
  for (const row of parsed.rows) {
    for (let i = 0; i < sourceIndexes.length; i++) {
      const raw = row[sourceIndexes[i]]
      const value = dateTypes[i] ? dateCell(raw, dateTypes[i])
        : numeric[i] && typeof raw === 'string' && !raw.trim() ? null : raw
      if (dateTypes[i] && value === undefined) {
        const issue = invalidDates.get(targets[i]) ?? { count: 0, example: String(raw).slice(0, 48) }
        issue.count++
        invalidDates.set(targets[i], issue)
      }
      cells[i] = csvValue(value)
    }
    const line = cells.join(',')
    length += line.length + 1
    lines.push(line)
    if (length >= 256 * 1024) {
      parts.push(new Blob([lines.join('\n')]))
      // Keep exactly one separator before the next record, even across parts.
      lines.length = 0
      lines.push('')
      length = 0
    }
  }
  if (invalidDates.size) throw new Error([...invalidDates].map(([name, issue]) =>
    `字段「${name}」有 ${issue.count} 个无效日期，例如 ${issue.example}`).join('；'))
  if (lines.length > 1 || !parts.length) parts.push(lines.join('\n'))
  const baseName = parsed.name.replace(/\.[^.]+$/, '') || 'import'
  return new File(parts, `${baseName}.csv`, { type: 'application/vnd.rightdata.import+csv' })
}

export function parseJobProgress(progress: unknown): { phase: string; percent?: number } {
  if (typeof progress === 'string') {
    try {
      return parseJobProgress(JSON.parse(progress) as unknown)
    } catch {
      return { phase: progress }
    }
  }
  if (progress && typeof progress === 'object') {
    const value = progress as { phase?: unknown; percent?: unknown }
    return {
      phase: typeof value.phase === 'string' ? value.phase : 'running',
      percent: typeof value.percent === 'number' ? value.percent : undefined,
    }
  }
  return { phase: 'queued' }
}

export function parseJobResult(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      return parseJobResult(JSON.parse(value) as unknown)
    } catch {
      return null
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export function jobStateText(state: string): string {
  return ({ queued: '等待处理', running: '处理中', succeeded: '已完成', complete: '已完成', failed: '失败', canceled: '已取消', expired: '已过期' } as Record<string, string>)[state] || '处理中'
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  const value = bytes / (1024 ** index)
  return `${value >= 10 || index === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`
}
