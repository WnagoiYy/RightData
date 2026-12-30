import type { User } from '../../lib/api'

export type ExportStamp = {
  id: string; actor: string; name: string; company: string; position: string
  time: string; source: string; png: Uint8Array
}

let current: User | undefined
export function setExportUser(user?: User) { current = user }

export function createExportStamp(source: string): ExportStamp {
  if (!current?.id) throw new Error('导出前请先登录')
  const name = current.displayName?.trim() || current.username
  const company = current.company?.trim() || ''
  const id = 'RD-' + crypto.randomUUID()
  const now = new Date()
  const time = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', ' ')
  const canvas = document.createElement('canvas')
  canvas.width = 420
  canvas.height = 300
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法生成导出水印')
  ctx.translate(210, 150)
  ctx.rotate(-Math.PI / 6)
  ctx.textAlign = 'center'
  ctx.fillStyle = '#e1e5eb'
  ctx.font = '16px "Microsoft YaHei", sans-serif'
  ctx.fillText([name, company].filter(Boolean).join(' · '), 0, -18, 350)
  ctx.font = '13px sans-serif'
  ctx.fillText(time, 0, 6)
  ctx.fillText(id, 0, 28, 350)
  const png = Uint8Array.from(atob(canvas.toDataURL('image/png').split(',')[1]), c => c.charCodeAt(0))
  return { id, actor: current.id, name, company, position: current.position || '', time, source, png }
}

export async function saveStamped(stamp: ExportStamp, save: () => Promise<unknown>, warn: () => void) {
  if (current?.id !== stamp.actor) throw new Error('登录用户已变更，请重新导出')
  await save()
  try {
    const { api } = await import('../../lib/api')
    if (current?.id !== stamp.actor) throw new Error()
    await api.recordExportEvent(stamp.id, 'success')
  } catch { warn() }
}
