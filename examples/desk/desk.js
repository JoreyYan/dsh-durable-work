/** An order desk in about 70 lines: people message an agent, and it places orders in another system.
 * This is all the code you write; the three plugins do the rest. */
import { createServer } from 'node:http'
import { NotSentError } from '@open-coo/dsh-outbox'

export const name = 'desk'
export const inject = ['tools', 'workQueue', 'effectReceipts', 'outbox']

export async function apply(ctx, { world }) {
  const call = (path, options = {}) => fetch(world + path, { ...options, headers: { 'content-type': 'application/json' } })

  // 1. The way in: every message becomes a job. It is safe on disk before we answer 202.
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, from, text } = JSON.parse(body)
    const { duplicate } = ctx.workQueue.accept({ user: from, source: 'desk', eventId: id, prompt: text, reply: { channel: 'chat', to: from } })
    res.writeHead(202).end(JSON.stringify({ duplicate }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  ctx.effect(() => () => { server.closeAllConnections(); server.close() })

  // 2. A tool that writes. The receipt id goes along, so that the order can be found again.
  ctx.tools.register({
    name: 'create_order', description: 'Place an order.',
    parameters: { type: 'object', properties: { item: { type: 'string' }, qty: { type: 'integer' } }, required: ['item', 'qty'] },
    output: { schema: {}, render: (_args, order) => [{ type: 'text', text: JSON.stringify(order) }] },
    async execute({ item, qty }, exec) {
      const response = await call('/orders', { method: 'POST', body: JSON.stringify({ ref: ctx.effectReceipts.idOf(exec), item, qty }), signal: exec.signal })
      if (!response.ok) throw new Error('the order system answered ' + response.status)
      return response.json()
    },
  })

  // 3. How to find out whether an order landed. It only reads.
  ctx.effectReceipts.verify('create_order', async ({ id, signal }) => {
    const response = await call('/orders?ref=' + id, { signal })
    if (!response.ok) return null
    const [order] = await response.json()
    return order ? { landed: true, value: order } : { landed: false }
  })

  // 4. The way out.
  ctx.outbox.channel('chat', {
    async send({ id, to, text, signal }) {
      const response = await call('/chat', { method: 'POST', body: JSON.stringify({ id, to, text }), signal })
      if (response.status === 503) throw new NotSentError('the chat service is down')
      if (!response.ok) throw new Error('the chat service answered ' + response.status)
    },
  })

  // 5. Whoever was told "not yet" hears back once the uncertain write is settled.
  const waiting = new Map()
  ctx.on('tools/result', (exec, result) => {
    const job = result.error?.info?.code === 'EFFECT_UNKNOWN' && ctx.workQueue.current(exec.agent.session.id)
    if (job) waiting.set(job.user, job)
  })
  ctx.on('effect-receipts/settled', receipt => {
    for (const [user, job] of waiting) {
      const own = receipt.sessionId === job.sessionId
      ctx.workQueue.accept({
        user, source: 'desk', eventId: `settled:${receipt.id}:${user}`, reply: job.reply,
        prompt: own ? `[system] Verified: your earlier ${receipt.tool} call ${receipt.state === 'landed' ? 'landed: ' + JSON.stringify(receipt.value) : 'did not land'}. Tell the user.`
          : '[system] The order system is available again. Do now what you held back, and tell the user.',
      })
    }
    waiting.clear()
  })

  process.send?.({ port: server.address().port })
}
