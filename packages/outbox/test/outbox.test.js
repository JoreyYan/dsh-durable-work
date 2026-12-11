import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { testHost, tempHome, until, packageUrl } from '../../../testkit/test-host.js'
import { NotSentError } from '../index.js'
import { quietHours } from '../quiet.js'

async function host(t, { config, plugins = [], script = () => ({ text: 'ok' }), ...rest } = {}) {
  const started = await testHost(t, { script, plugins: [{ id: 'outbox', name: packageUrl('outbox'), config: { pollMs: 25, retryMs: 20, ...config } }, ...plugins], ...rest })
  return { ...started, outbox: started.ctx.outbox }
}

/** A chat service that records what people received. */
function chat(faults = []) {
  const service = { got: [], send: async message => {
    const fault = faults.shift()
    if (fault === 'before') throw new NotSentError('connection refused')
    if (fault === 'refused') throw new NotSentError('blocked by the recipient', { permanent: true })
    service.got.push(message)
    if (fault === 'after') throw new Error('connection reset')
    return { message_id: 'm' + service.got.length }
  } }
  return service
}

const note = (key, more = {}) => ({ key, channel: 'chat', to: 'ann', text: key, ...more })
const ended = (outbox, id) => until(() => ['sent', 'failed'].includes(outbox.message(id).state) && outbox.message(id))
const texts = service => service.got.map(m => m.text)
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))

test('a message is sent and its receipt is kept', async t => {
  const { outbox } = await host(t), service = chat()
  outbox.channel('chat', service)
  const { message } = outbox.send(note('hello', { data: { thread: 3 } }))
  assert.deepEqual((await ended(outbox, message.id)).receipt, { message_id: 'm1' })
  assert.equal(service.got[0].id, message.id)
  assert.deepEqual(service.got[0].data, { thread: 3 })
})

test('the same key is only sent once', async t => {
  const { outbox } = await host(t), service = chat()
  outbox.channel('chat', service)
  const { message } = outbox.send(note('hello'))
  assert.equal(outbox.send(note('hello')).duplicate, true)
  await ended(outbox, message.id)
  assert.equal(outbox.send(note('hello')).duplicate, true)
  await pause(100)
  assert.deepEqual(texts(service), ['hello'])
})

test('a message waits for its channel', async t => {
  const { outbox } = await host(t), service = chat()
  const { message } = outbox.send(note('hello'))
  await pause(100)
  assert.equal(outbox.message(message.id).state, 'pending')
  outbox.channel('chat', service)
  await ended(outbox, message.id)
})

test('a message that certainly did not go out is tried again, and later ones wait their turn', async t => {
  const { outbox } = await host(t), service = chat(['before', 'before'])
  outbox.channel('chat', service)
  outbox.send(note('one'))
  const { message } = outbox.send(note('two'))
  await ended(outbox, message.id)
  assert.deepEqual(texts(service), ['one', 'two'])
})

test('one unreachable person does not hold up the others', async t => {
  const { outbox } = await host(t), got = []
  outbox.channel('chat', { send: async m => { if (m.to === 'ann') throw new NotSentError('offline'); got.push(m.to) } })
  outbox.send(note('one'))
  const { message } = outbox.send(note('two', { to: 'bob' }))
  await ended(outbox, message.id)
  assert.deepEqual(got, ['bob'])
})

test('a message that may have gone out is not sent again', async t => {
  const { outbox, ctx } = await host(t), service = chat(['after']), unknown = []
  ctx.on('outbox/unknown', m => unknown.push(m.id))
  outbox.channel('chat', service)
  const { message } = outbox.send(note('hello'))
  await until(() => outbox.message(message.id).state === 'unknown')
  await pause(150)
  assert.deepEqual(texts(service), ['hello'])
  assert.deepEqual(unknown, [message.id])
  outbox.resolve(message.id, true)
  assert.equal(outbox.message(message.id).state, 'sent')
})

test('a channel that can look a message up settles it', async t => {
  const { outbox } = await host(t), service = chat(['after', null, 'before-but-unsure'])
  let found = true
  outbox.channel('chat', { ...service, check: async () => found })
  const first = outbox.send(note('went out'))
  await ended(outbox, first.message.id)
  assert.deepEqual(texts(service), ['went out'])

  let tries = 0
  found = false
  outbox.channel('flaky', { send: async () => { if (++tries === 1) throw new Error('timeout') }, check: async () => found })
  const second = outbox.send(note('did not', { channel: 'flaky' }))
  await ended(outbox, second.message.id)
  assert.equal(tries, 2)
})

test('a channel that ignores repeats is simply asked again, with the same id', async t => {
  const { outbox } = await host(t), service = chat(['after'])
  outbox.channel('chat', { ...service, idempotent: true })
  const { message } = outbox.send(note('hello'))
  await ended(outbox, message.id)
  assert.deepEqual(service.got.map(m => m.id), [message.id, message.id])
})

test('once the service has forgotten the id, a repeat is no longer safe', async t => {
  const { outbox } = await host(t, { config: { retryMs: 120 } }), service = chat(['after', 'after'])
  outbox.channel('chat', { ...service, idempotent: 100 })
  const { message } = outbox.send(note('hello'))
  await until(() => outbox.message(message.id).state === 'unknown')
  await pause(150)
  assert.equal(outbox.message(message.id).state, 'unknown')
  assert.ok(service.got.length <= 2)
})

test('a message refused for good fails and does not hold up the next one', async t => {
  const { outbox } = await host(t), service = chat(['refused'])
  outbox.channel('chat', service)
  const first = outbox.send(note('one')), second = outbox.send(note('two'))
  assert.equal((await ended(outbox, first.message.id)).state, 'failed')
  assert.equal((await ended(outbox, second.message.id)).state, 'sent')
})

test('a message nobody could send in time is given up on', async t => {
  const { outbox } = await host(t, { config: { giveUpAfterMs: 150 } })
  outbox.channel('chat', { send: async () => { throw new NotSentError('offline') } })
  const { message } = outbox.send(note('hello'))
  const failed = await ended(outbox, message.id)
  assert.equal(failed.state, 'failed')
  assert.equal(failed.error, 'offline')
})

test('a channel that hangs is cut off', async t => {
  const { outbox } = await host(t, { config: { sendTimeoutMs: 100 } })
  outbox.channel('chat', { send: () => new Promise(() => {}) })
  const { message } = outbox.send(note('hello'))
  await until(() => outbox.message(message.id).state === 'unknown')
})

test('quiet hours hold everything but urgent messages', async t => {
  const now = new Date(), hm = at => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at)
  const { outbox } = await host(t, { config: { quietHours: `${hm(+now - 3_600_000)}-${hm(+now + 3_600_000)}`, timeZone: 'UTC' } }), service = chat()
  outbox.channel('chat', service)
  const held = outbox.send(note('reminder'))
  const urgent = outbox.send(note('answer', { urgent: true }))
  await ended(outbox, urgent.message.id)
  assert.equal(outbox.message(held.message.id).state, 'pending')
  assert.deepEqual(texts(service), ['answer'])
})

test('quiet hours cross midnight and follow their own time zone', () => {
  const quiet = quietHours('22:00-08:00', 'Asia/Shanghai')
  assert.equal(quiet(Date.parse('2026-06-01T23:30:00+08:00')), true)
  assert.equal(quiet(Date.parse('2026-06-01T07:59:00+08:00')), true)
  assert.equal(quiet(Date.parse('2026-06-01T08:00:00+08:00')), false)
  assert.equal(quiet(Date.parse('2026-06-01T21:59:00+08:00')), false)
  assert.throws(() => quietHours('22-8'), /look like/)
})

test('one incident is reported once until it is cleared', async t => {
  const { outbox } = await host(t), service = chat()
  outbox.channel('chat', service)
  const { message } = outbox.send(note('down 1', { incident: 'db' }))
  assert.equal(outbox.send(note('down 2', { incident: 'db' })).suppressed, true)
  const other = outbox.send(note('down 3', { incident: 'db', to: 'bob' }))
  outbox.clear('db')
  const again = outbox.send(note('down 4', { incident: 'db' }))
  for (const { message: m } of [{ message }, other, again]) await ended(outbox, m.id)
  assert.deepEqual(texts(service).toSorted(), ['down 1', 'down 3', 'down 4'])
})

for (const idempotent of [false, true]) {
  test(`crash while sending: ${idempotent ? 'asked again with the same id' : 'not sent again'}`, async t => {
    const home = tempHome(t)
    const first = await host(t, { home })
    const { message } = first.outbox.send(note('hello'))
    await first.close()
    const db = new DatabaseSync(join(home, 'outbox.sqlite'))
    db.prepare(`UPDATE messages SET state='sending',owner='999999:gone',attempts=1,first_tried_at=?`).run(Date.now())
    db.close()

    const { outbox } = await host(t, { home }), service = chat()
    outbox.channel('chat', { ...service, idempotent })
    if (idempotent) await ended(outbox, message.id)
    else await pause(150)
    assert.deepEqual(service.got.map(m => m.id), idempotent ? [message.id] : [])
    assert.equal(outbox.message(message.id).state, idempotent ? 'sent' : 'unknown')
  })
}

const queue = { id: 'queue', name: packageUrl('work-queue'), config: { agent: { provider: 'replay', model: 'replay' }, pollMs: 25, maxAttempts: 1 } }
const ask = (ctx, eventId, reply) => ctx.workQueue.accept({ user: 'ann', source: 'web', eventId, prompt: eventId, reply })

test('with dsh-work-queue, the answer goes to whoever asked', async t => {
  const { ctx, outbox } = await host(t, { plugins: [queue], script: rows => ({ text: 're: ' + rows.at(-1).text }) }), service = chat()
  outbox.channel('chat', service)
  ask(ctx, 'hello', { channel: 'chat', to: 'ann', thread: 'T1' })
  ask(ctx, 'nobody is waiting for this')
  await until(() => service.got.length)
  await pause(150)
  assert.deepEqual(texts(service), ['re: hello'])
  assert.equal(service.got[0].data.thread, 'T1')
})

test('with dsh-work-queue, one outage is one message, and the next one is reported again', async t => {
  let down = true
  const { ctx, outbox } = await host(t, { plugins: [queue], script: () => { if (down) throw new Error('no model'); return { text: 'fine' } } }), service = chat()
  outbox.channel('chat', service)
  const run = async eventId => {
    const { job } = ask(ctx, eventId, { channel: 'chat', to: 'ann' })
    await until(() => ['done', 'failed'].includes(ctx.workQueue.job(job.id).state))
    await pause(120)
  }
  await run('a'); await run('b')
  down = false
  await run('c')
  down = true
  await run('d')
  assert.equal(service.got.length, 3)
  assert.match(service.got[0].text, /could not finish.*model request failed/)
  assert.equal(service.got[1].text, 'fine')
  assert.match(service.got[2].text, /could not finish/)
})
