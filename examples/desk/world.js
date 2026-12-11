/** The world outside the agent: an order system and a chat service, with faults to switch on.
 * Neither of them recognizes repeats, so every mistake the agent makes shows. */
import { createServer } from 'node:http'

export async function startWorld() {
  const world = { orders: [], chat: [], erp: 'up', chatDown: false, onOrder: null, onChat: null }
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const url = new URL(req.url, 'http://world')
    const json = (value, status = 200) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))

    if (url.pathname === '/chat') {
      if (world.chatDown) return json({}, 503)
      const message = JSON.parse(body)
      world.chat.push(message)
      world.onChat?.(message)
      return json({})
    }
    if (world.erp === 'down') return json({}, 503)
    if (req.method === 'GET') return json(world.orders.filter(o => o.ref === url.searchParams.get('ref')))

    const order = { no: world.orders.length + 1, ...JSON.parse(body) }
    world.orders.push(order)
    if (world.erp === 'loses-reply') {
      // Saved, but the answer never gets back, and then the whole system goes away.
      world.erp = 'down'
      world.onOrder?.(order)
      return req.socket.destroy()
    }
    if (world.erp === 'hangs') { world.erp = 'up'; return world.onOrder?.(order) }
    json(order)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return Object.assign(world, { url: `http://127.0.0.1:${server.address().port}`, close() { server.closeAllConnections(); server.close() } })
}
