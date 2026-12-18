import dayjs from 'dayjs'
import type { ReportField } from './types'

export function formatPercentage(value: unknown, precision = 2) {
  const number = Number(value)
  return Number.isFinite(number) ? `${plainNumber(number * 100, precision)}%` : null
}

export function plainNumber(value: number, precision: number) {
  return value.toLocaleString('zh-CN', { useGrouping: false, minimumFractionDigits: precision, maximumFractionDigits: precision })
}

export const reportShowTypes = ['文本', '整数', '小数', '百分比', '复选', '日期', '日期时间', '标签']
export const reportSearchTypes = ['无', '文本精确匹配', '文本模糊匹配', '日期', '日期范围', '日期时间', '日期时间范围', '数字', '数字范围', '年份', '年份范围', '月份', '月份范围', '下拉选项', '下拉选项(自动读取)']

export function normalizedReportSearch(field: { searchType: string; searchFunc: string }) {
  let searchType = field.searchType || '无'
  if (searchType === '文本') searchType = field.searchFunc === '范围' ? '数字范围' : field.searchFunc === '精确' ? '文本精确匹配' : '文本模糊匹配'
  else if (searchType === '精确匹配') searchType = '文本精确匹配'
  else if (searchType === '模糊匹配') searchType = '文本模糊匹配'
  else if (searchType === '数值范围') searchType = '数字范围'
  else if (searchType === '下拉') searchType = '下拉选项'
  return { searchType, searchFunc: searchType.includes('范围') ? '范围' : searchType === '文本模糊匹配' ? '模糊' : '精确' }
}

export function reportUnitOptions(showType: string) {
  switch (showType) {
    case '整数': return [{ value: 'raw', label: '原值' }, { value: 'wan', label: '万（2位小数）' }, { value: 'yi', label: '亿（2位小数）' }]
    case '小数': case '百分比': return [{ value: '2', label: '2位小数' }, { value: '1', label: '1位小数' }, { value: '0', label: '无小数位' }]
    case '日期': return [{ value: 'YYYY-MM-DD', label: 'YYYY-MM-DD' }, { value: 'YYYYMMDD', label: 'YYYYMMDD' }]
    default: return []
  }
}

export function defaultReportUnit(showType: string) { return reportUnitOptions(showType)[0]?.value ?? '' }
export function isNumericField(field: Pick<ReportField, 'dataType'>) { return /^(?:U?(?:TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT)|INT|(?:DECIMAL|NUMERIC)(?:\(\d+,\s*\d+\))?|DOUBLE|FLOAT|REAL)$/i.test(field.dataType?.trim() || '') }

export function formatReportValue(value: unknown, field: Pick<ReportField, 'showType' | 'unitFormat'>): string {
  if (value === null || value === undefined || value === '') return '-'
  const unit = field.unitFormat || defaultReportUnit(field.showType)
  const precision = ['0', '1', '2'].includes(unit) ? Number(unit) : 2
  if (field.showType === '日期' || field.showType === '日期时间') {
    const parsed = dayjs(String(value))
    return parsed.isValid() ? parsed.format(field.showType === '日期时间' ? 'YYYY-MM-DD HH:mm:ss' : unit) : String(value)
  }
  if (field.showType === '百分比') return formatPercentage(value, precision) ?? String(value)
  if (field.showType === '整数') {
    const text = String(value).trim()
    // Preserve exact BIGINT values; integer conversion must not round through JS Number.
    if (/^-?\d+$/.test(text)) {
      const integer = BigInt(text)
      if (unit === 'raw') return integer.toString()
      const divisor = unit === 'yi' ? 100000000n : 10000n
      const abs = integer < 0 ? -integer : integer
      const cents = (abs * 100n + divisor / 2n) / divisor
      return `${integer < 0 && cents !== 0n ? '-' : ''}${cents / 100n}.${String(cents % 100n).padStart(2, '0')}${unit === 'yi' ? '亿' : '万'}`
    }
    const number = Number(value)
    if (!Number.isFinite(number)) return String(value)
    return unit === 'raw' ? plainNumber(number, 0) : `${plainNumber(number / (unit === 'yi' ? 100000000 : 10000), 2)}${unit === 'yi' ? '亿' : '万'}`
  }
  if (field.showType === '小数') {
    const number = Number(value)
    return Number.isFinite(number) ? plainNumber(number, precision) : String(value)
  }
  return String(value)
}

export function reportExample(field: Pick<ReportField, 'showType' | 'unitFormat'>) {
  const examples: Record<string, unknown> = { 文本: '权益产品', 标签: '权益', 整数: field.unitFormat === 'yi' ? '123456789' : '1234567', 小数: 1234.567, 百分比: 0.125, 日期: '2026-09-06', 日期时间: '2026-09-06 14:32:18', 复选: true }
  return field.showType === '复选' ? '已勾选' : formatReportValue(examples[field.showType] ?? '权益产品', field)
}

export function reportColumnWidth(field: Pick<ReportField, 'width' | 'widthUnit'>, availableWidth: number) {
  return field.widthUnit === '%' ? Math.max(1, availableWidth * Math.min(100, Math.max(1, field.width || 10)) / 100) : Math.max(40, field.width || 140)
}

