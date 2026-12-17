import type { ReportBody, ResourceFilter } from './types'
import type { SourceField } from './SourcePicker'

export type ReportSchemaDiff = {
  added: SourceField[]
  changed: SourceField[]
  removed: string[]
}

export function missingReportRules(report: ReportBody) {
  const names = new Set(report.fields?.map(field => field.fieldName.toLowerCase()))
  const missing = new Set<string>()
  const check = (section: string, name?: string) => {
    if (name && !names.has(name.toLowerCase())) missing.add(section + '「' + name + '」')
  }
  const visit = (filter: ResourceFilter) => {
    if (filter.rules) filter.rules.forEach(visit)
    else check('固定过滤', filter.field)
  }
  report.fixedFilters?.forEach(visit)
  report.sortRules?.forEach(rule => check('默认排序', rule.trim().replace(/\s+(asc|desc)$/i, '')))
  if (report.dataPermission?.enabled) {
    const exactNames = new Set(report.fields?.map(field => field.fieldName))
    report.dataPermission.rules?.forEach(rule => {
      if (!exactNames.has(rule.field)) missing.add('数据权限「' + rule.field + '」')
    })
  }
  return [...missing]
}
