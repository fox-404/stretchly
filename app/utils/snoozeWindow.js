// 本地修改版：判断「临时有事」按钮是否处于允许使用的时段。
// start / end 为 "HH:mm" 字符串；hour:minute 相同表示全天可用。
export function isWithinSnoozeWindow (start, end, now = new Date()) {
  const toMinutes = (value) => {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? ''))
    if (!match) return null
    const hours = Number(match[1])
    const minutes = Number(match[2])
    if (hours > 23 || minutes > 59) return null
    return hours * 60 + minutes
  }

  const from = toMinutes(start)
  const until = toMinutes(end)
  if (from === null || until === null) return false
  if (from === until) return true

  const current = now.getHours() * 60 + now.getMinutes()
  return from < until
    ? current >= from && current < until
    : current >= from || current < until
}
