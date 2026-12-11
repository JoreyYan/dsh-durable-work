import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { testHost, tempHome, tool, until, packageUrl } from '../../../testkit/test-host.js'

const queue = (config = {}) => ({ id: 'queue', name: packageUrl('work-queue'), config: { agent: { provider: 'replay', model: 'replay' }, pollMs: 25, retryMs: 0, ...config } })

async function host(t, { config, plugins = [], ...rest }) {
  const started = await testHost(t, { plugins: [queue(config), ...plugins], ...rest })
  return { ...started, queue: started.ctx.workQueue }
}

const event = (eventId, more = {}) => ({ user: 'ann', source: 'web', eventId, prompt: eventId, ...more })
const ended = (queue, id) => until(() => { const job = queue.job(id); return ['done', 'failed', 'cancelled'].includes(job.state) && job })
const echo = rows => ({ text: 're: ' + rows.findLast(r => r.role === 'user').text })
const gate = () => { let open; const wait = new Promise(resolve => { open = resolve }); return { open, wait } }

test('an event becomes a job, is answered, and is announced', async t => {
  const { queue } = await host(t, { script: echo })
  const told = []
  queue.onSettled(job => { told.push(job) })
  const { job, duplicate } = queue.accept(event('hello', { context: { room: 7 } }))
  assert.equal(duplicate, false)
  const done = await ended(queue, job.id)
  assert.equal(done.result, 're: hello')
  await until(() => told.length)
  assert.deepEqual(told.map(j => [j.id, j.context]), [[job.id, { room: 7 }]])
})

test('the same event delivered again is one job; the same id with other content is refused', async t => {
  let calls = 0
  const { queue } = await host(t, { script: rows => { calls++; return echo(rows) } })
  const first = queue.accept(event('e1'))
  const again = queue.accept(event('e1'))
  assert.equal(again.duplicate, true)
  assert.equal(again.job.id, first.job.id)
  await ended(queue, first.job.id)
  assert.equal(queue.accept(event('e1')).job.state, 'done')
  assert.throws(() => queue.accept(event('e1', { prompt: 'something else' })), /different content/)
  assert.equal(calls, 1)
})

test('bad events are refused before anything is stored', async t => {
  const { queue } = await host(t, { script: echo })
  assert.throws(() => queue.accept(event('x', { user: '' })), /non-empty user/)
  assert.throws(() => queue.accept(event('x', { lane: 'nope' })), /Unknown lane nope/)
  assert.equal(queue.list().length, 0)
})

test('each person has one conversation that goes on', async t => {
  const { queue } = await host(t, { script: rows => ({ text: rows.filter(r => r.role === 'user').map(r => r.text).join('+') }) })
  const run = async e => (await ended(queue, queue.accept(e).job.id)).result
  assert.equal(await run(event('one')), 'one')
  assert.equal(await run(event('two')), 'one+two')
  assert.equal(await run(event('three', { user: 'bob' })), 'three')
})

test('one person is served in order, two people at once', async t => {
  const held = gate(), started = []
  const { queue } = await host(t, {
    script: async rows => {
      const said = rows.findLast(r => r.role === 'user').text
      started.push(said)
      if (said === 'ann-1') await held.wait
      return { text: 'ok' }
    },
  })
  const jobs = [event('ann-1'), event('ann-2'), event('bob-1', { user: 'bob' })].map(e => queue.accept(e).job.id)
  await ended(queue, jobs[2])
  assert.deepEqual(started.toSorted(), ['ann-1', 'bob-1'])
  held.open()
  await ended(queue, jobs[1])
})

test('people do not wait for background work', async t => {
  const held = gate()
  const { queue } = await host(t, {
    script: async rows => {
      const said = rows.findLast(r => r.role === 'user').text
      if (said.startsWith('report')) await held.wait
      return { text: said }
    },
  })
  const background = ['report-1', 'report-2', 'report-3'].map((id, i) => queue.accept(event(id, { user: 'cron' + i, lane: 'background' })).job.id)
  await until(() => queue.job(background[0]).state === 'running')
  assert.equal((await ended(queue, queue.accept(event('question')).job.id)).result, 'question')
  assert.equal(queue.job(background[1]).state, 'pending')
  assert.equal(queue.stats().background.running, 1)
  held.open()
  await Promise.all(background.map(id => ended(queue, id)))
})

test('a job can be set for later', async t => {
  const { queue } = await host(t, { script: echo })
  const at = Date.now() + 400
  const { job } = queue.accept(event('later', { runAt: at }))
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(queue.job(job.id).state, 'pending')
  assert.ok((await ended(queue, job.id)).startedAt >= at)
})

test('a waiting or a running job can be cancelled', async t => {
  const held = gate()
  const { queue } = await host(t, { script: async () => { await held.wait; return { text: 'too late' } } })
  const running = queue.accept(event('a')).job.id
  const waiting = queue.accept(event('b')).job.id
  await until(() => queue.job(running).state === 'running')
  assert.equal(queue.cancel(waiting), true)
  assert.equal(queue.cancel(running), true)
  held.open()
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.deepEqual([running, waiting].map(id => queue.job(id).state), ['cancelled', 'cancelled'])
  assert.equal(queue.cancel(running), false)
})

test('a failed attempt is continued, not started over', async t => {
  const seen = []
  let failures = 1
  const { queue } = await host(t, {
    script: rows => {
      seen.push(rows.findLast(r => r.role === 'user').text)
      if (failures-- > 0) throw new Error('model down')
      return { text: 'fine' }
    },
  })
  const job = await ended(queue, queue.accept(event('do it')).job.id)
  assert.equal(job.result, 'fine')
  assert.equal(job.attempts, 2)
  assert.equal(seen[0], 'do it')
  assert.match(seen[1], /previous attempt.*interrupted/)
})

test('a job that keeps failing is given up on, and that is announced too', async t => {
  const { queue } = await host(t, { config: { maxAttempts: 2 }, script: () => { throw new Error('model down') } })
  const told = []
  queue.onSettled(job => { told.push(job.state) })
  const job = await ended(queue, queue.accept(event('x')).job.id)
  assert.equal(job.state, 'failed')
  assert.equal(job.attempts, 2)
  assert.match(job.error, /model request failed/)
  await until(() => told.length)
  assert.deepEqual(told, ['failed'])
})

test('a turn that takes too long is stopped', async t => {
  const { queue } = await host(t, {
    config: { turnTimeoutMs: 1_000, maxAttempts: 1 },
    script: (_rows, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
  })
  assert.match((await ended(queue, queue.accept(event('x')).job.id)).error, /time limit/)
})

test('a closed gate pauses the work but not the intake', async t => {
  const { queue } = await host(t, { script: echo })
  let open = false
  queue.gate(() => open)
  const { job } = queue.accept(event('x'))
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(queue.job(job.id).state, 'pending')
  open = true
  await ended(queue, job.id)
})

test('an announcement that throws is made again', async t => {
  const { queue } = await host(t, { script: echo })
  let tries = 0
  queue.onSettled(() => { if (++tries < 3) throw new Error('not now') })
  queue.accept(event('x'))
  await until(() => tries === 3)
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(tries, 3)
})

test('stopping the host hands the job back without using up an attempt', async t => {
  const home = tempHome(t), held = gate()
  const first = await host(t, { home, script: async () => { await held.wait; return { text: 'never' } } })
  const { job } = first.queue.accept(event('x'))
  await until(() => first.queue.job(job.id).state === 'running')
  const closing = first.close()
  held.open()
  await closing
  const second = await host(t, { home, script: () => ({ text: 'finished' }) })
  const done = await ended(second.queue, job.id)
  assert.equal(done.result, 'finished')
  assert.equal(done.attempts, 1)
})

test('crash after the answer, before it was recorded: the model is not asked again', async t => {
  const home = tempHome(t)
  const first = await host(t, { home, script: () => ({ text: 'the answer' }) })
  const { job } = first.queue.accept(event('x'))
  await ended(first.queue, job.id)
  await first.close()
  // Put the job back to how a dying process leaves it: running, owned by a process that is gone.
  const db = new DatabaseSync(join(home, 'work-queue.sqlite'))
  db.prepare(`UPDATE jobs SET state='running',owner='999999:gone',lease_until=?,result=NULL,ended_at=NULL,announced=0`).run(Date.now() + 60_000)
  db.close()

  let asked = 0
  const second = await host(t, { home, script: () => { asked++; return { text: 'another answer' } } })
  const told = []
  second.queue.onSettled(j => { told.push(j.result) })
  assert.equal((await ended(second.queue, job.id)).result, 'the answer')
  await until(() => told.length)
  assert.equal(asked, 0)
  assert.deepEqual(told, ['the answer'])
})

test('kill -9 in the middle of a write: the job finishes after restart, and the write happens once', async t => {
  const home = tempHome(t)
  const child = fork(new URL('./killed-host.js', import.meta.url), [home], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] })
  await new Promise((resolve, reject) => {
    child.once('message', resolve)
    child.once('exit', code => reject(new Error('host exited early: ' + code)))
  })
  child.removeAllListeners('exit')
  const gone = new Promise(resolve => child.once('exit', resolve))
  child.kill('SIGKILL')
  await gone

  // The order had been saved when the process died; only the reply was lost.
  const orders = ['A']
  let writes = 0
  const { queue } = await host(t, {
    home, plugins: [{ id: 'effects', name: packageUrl('effects'), config: { writes: ['create_order'], verifyEveryMs: 100 } }],
    script: rows => {
      const answer = rows.findLast(r => r.role === 'tool' && r.text.includes('order'))
      return answer ? { text: 'Done: ' + answer.text } : { tool: 'create_order', args: { no: 'A' } }
    },
    setup(ctx) {
      ctx.tools.register(tool('create_order', async ({ no }) => { writes++; orders.push(no); return { order: no } }, { type: 'object', properties: { no: { type: 'string' } } }))
      ctx.inject(['effectReceipts'], sub => {
        sub.effectReceipts.verify('create_order', async ({ args }) => orders.includes(args.no) ? { landed: true, value: { order: args.no } } : { landed: false })
      })
    },
  })
  const [job] = queue.list()
  const done = await ended(queue, job.id)
  assert.equal(done.state, 'done')
  assert.equal(done.result, 'Done: {"order":"A"}')
  assert.equal(done.attempts, 2)
  assert.equal(writes, 0)
  assert.deepEqual(orders, ['A'])
})
