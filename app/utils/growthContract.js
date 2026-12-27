// 个人成长系统事件导出契约（contracts/stretchly-events.schema.json，Issue P13 / P14）
// 严格输出五个字段，事件类型限定为成长系统白名单，便于按 id 增量去重。
export const CONTRACT_VERSION = '1.0'

export const ALLOWED_TYPES = Object.freeze([
  'work_start', 'short_break', 'long_break',
  'postpone', 'skip', 'pause', 'resume', 'break_end'
])

const TYPE_MAP = {
  'work.started': () => 'work_start',
  'break.started': (event) => event.breakType === 'long' ? 'long_break' : 'short_break',
  'break.ended': () => 'break_end',
  'break.manually-finished': () => 'break_end',
  'break.postponed': () => 'postpone',
  'break.snoozed': () => 'postpone',
  'break.skipped': () => 'skip',
  'breaks.paused': () => 'pause',
  'breaks.resumed': () => 'resume'
}

export function toContractEvent (raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.type !== 'string') return null
  const mapper = TYPE_MAP[raw.type]
  if (!mapper) return null

  const type = mapper(raw)
  if (!ALLOWED_TYPES.includes(type)) return null

  const actualMs = Date.parse(raw.occurredAt)
  if (!Number.isFinite(actualMs)) return null

  const plannedMs = Number(raw.plannedUtcMs)
  const plannedUtcMs = Number.isFinite(plannedMs) ? plannedMs : actualMs

  const id = typeof raw.eventId === 'string' ? raw.eventId : ''
  if (!id) return null

  return {
    id,
    type,
    plannedUtcMs,
    actualUtcMs: actualMs,
    version: typeof raw.version === 'string' && raw.version ? raw.version : CONTRACT_VERSION
  }
}

export function toContractEvents (events) {
  if (!Array.isArray(events)) return []
  const seen = new Set()
  const result = []
  for (const raw of events) {
    const event = toContractEvent(raw)
    if (!event || seen.has(event.id)) continue
    seen.add(event.id)
    result.push(event)
  }
  return result
}
