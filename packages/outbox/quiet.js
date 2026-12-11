/** Quiet hours, as a wall-clock window such as `22:00-08:00` in one time zone. */

const minutes = (h, m) => Number(h) * 60 + Number(m)

/** @returns {(at: number) => boolean} whether a moment lies inside the window */
export function quietHours(spec, timeZone) {
  if (!spec) return () => false
  const m = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(spec)
  if (!m) throw new Error('Quiet hours look like 22:00-08:00')
  const start = minutes(m[1], m[2]), end = minutes(m[3], m[4])
  if (start === end) throw new Error('Quiet hours must not start and end at the same time')
  const clock = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return at => {
    const now = minutes(...clock.format(at).split(':'))
    return start < end ? now >= start && now < end : now >= start || now < end
  }
}
