/** Plays the model, so that the demo needs no key and always goes the same way. */
export default rows => {
  const at = rows.findLastIndex(r => r.role === 'user' && !r.text.startsWith('[dsh-effects]'))
  const said = rows[at].text
  const answer = rows.slice(at).findLast(r => r.role === 'tool')
  const [, qty, item] = rows.findLast(r => r.role === 'user' && /order \d+/i.test(r.text))?.text.match(/order (\d+) (\S+)/i) ?? []

  const verified = /Verified: .* landed: (.*)\. Tell the user/.exec(said)
  if (verified) {
    const order = JSON.parse(verified[1])
    return { text: `It did go through: order #${order.no}, ${order.qty} × ${order.item}.` }
  }
  if (!item) return { text: 'Hello! What would you like to order?' }
  if (!answer) return { tool: 'create_order', args: { item, qty: Number(qty) } }
  if (/was NOT sent/.test(answer.text)) return { text: 'Not ordered yet: I am still checking an earlier order. I will let you know.' }
  if (/not known/.test(answer.text)) return { text: 'The order system did not answer. I am checking whether it went through.' }
  if (/^Error/.test(answer.text)) return { text: 'That did not work: ' + answer.text }
  return { text: `Done: order #${JSON.parse(answer.text).no}, ${qty} × ${item}.` }
}
