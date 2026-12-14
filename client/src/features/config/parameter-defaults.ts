import dayjs from 'dayjs'
import type { ResourceParameter } from './types'

export function parameterDefaults(parameters: ResourceParameter[]): Record<string, unknown> {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date())
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? ''
  const today = `${part('year')}-${part('month')}-${part('day')}`
  return Object.fromEntries(parameters.map(parameter => {
    let value = parameter.defaultValue ?? (parameter.type === 'multiSelect' || parameter.type === 'dateRange' ? [] : '')
    if (parameter.defaultMode === 'today') value = parameter.type === 'dateRange' ? [today, today] : parameter.type === 'month' ? today.slice(0, 7) : today
    if (parameter.defaultMode === 'currentMonth') value = parameter.type === 'dateRange' ? [`${today.slice(0, 7)}-01`, dayjs(today).endOf('month').format('YYYY-MM-DD')] : parameter.type === 'month' ? today.slice(0, 7) : `${today.slice(0, 7)}-01`
    return [parameter.key, value]
  }))
}
