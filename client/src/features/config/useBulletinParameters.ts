import { useEffect, useRef, useState } from 'react'
import { formatError } from './core'
import type { Execute } from './resource-ui'
import type { BulletinBody } from './types'

export function useBulletinParameters(body: BulletinBody, params: Record<string, unknown>, execute: Execute) {
  const [options, setOptions] = useState<Record<string, string[]>>({})
  const [error, setError] = useState('')
  const exec = useRef(execute); exec.current = execute
  const key = JSON.stringify([body.parameters, body.dataSources, params])
  useEffect(() => {
    let active = true
    setError('')
    const dynamic = (body.parameters ?? []).filter(item => item.optionsMode === 'source' && item.optionsSourceKey)
    void Promise.all(dynamic.map(async item => {
      const data = await exec.current('', params, { sourceKey: item.optionsSourceKey })
      const field = data.fields[0]?.name
      return [item.key, Array.from(new Set(data.rows.map(row => String(row[field] ?? '')).filter(Boolean)))] as const
    })).then(items => { if (active) setOptions(Object.fromEntries(items)) }).catch(cause => { if (active) setError(formatError(cause, '参数选项加载失败')) })
    return () => { active = false }
    // The signature tracks source and parameter changes without rerunning on closure identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return { parameters: (body.parameters ?? []).map(item => item.optionsMode === 'source' ? { ...item, options: options[item.key] ?? [] } : item), error }
}
