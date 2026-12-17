import { useState, type Key } from 'react'
import { Button } from 'antd'
import { ExpandAltOutlined, ShrinkOutlined } from '@ant-design/icons'

export function useMenuExpansion(all: string[], defaults: string[]) {
  const [overrides, setOverrides] = useState(new Map<string, boolean>())
  const initial = new Set(defaults)
  const expandedRowKeys = all.filter(id => overrides.get(id) ?? initial.has(id))
  const full = all.length > 0 && expandedRowKeys.length === all.length
  const setOpen = (id: string, open: boolean) => setOverrides(previous => new Map(previous).set(id, open))
  const onExpandedRowsChange = (keys: readonly Key[]) => {
    const selected = new Set(keys)
    setOverrides(new Map(all.map(id => [id, selected.has(id)])))
  }
  const toggle = <Button disabled={!all.length} icon={full ? <ShrinkOutlined /> : <ExpandAltOutlined />}
    onClick={() => onExpandedRowsChange(full ? [] : all)}>{full ? '全部收起' : '全部展开'}</Button>
  return { expandedRowKeys, onExpandedRowsChange, setOpen, toggle, reset: () => setOverrides(new Map()) }
}
