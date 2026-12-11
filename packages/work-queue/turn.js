/** Reading a session log: what became of a message. */

/** Find the turn a message started.
 * @returns {null|{text: string|null, reason: object|undefined}} null when the message never reached the log */
export function turnOf(events, messageId) {
  const at = events.findLastIndex(e => e.type === 'user/message' && e.data.id === messageId)
  if (at < 0) return null
  const turn = events.slice(0, at).findLast(e => e.type === 'turn/start')?.data.turn
  const rest = events.slice(at)
  const end = rest.find(e => e.type === 'turn/end' && e.data.turn === turn)
  const said = rest.findLast(e => e.type === 'assistant/message' && e.data.turn === turn)
  const text = said?.data.message.content.filter(c => c.type === 'text').map(c => c.text).join('\n').trim()
  return { reason: end?.data.reason, text: end?.data.reason?.kind === 'completed' && text ? text : null }
}

/** Why a turn gave no answer, as a short stable text. */
export function failureOf(turn) {
  const reason = turn?.reason
  if (reason?.kind === 'error') return `the model request failed: ${reason.error?.code ?? 'unknown error'}`
  if (reason?.kind === 'aborted') return `the turn was stopped: ${reason.reason?.reason ?? reason.reason?.kind ?? 'unknown reason'}`
  return 'the turn ended without an answer'
}
