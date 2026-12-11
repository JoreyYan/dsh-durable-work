import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { join } from 'node:path'
import { testHost, tempHome, tool, ask, callInOrder, until, packageUrl } from '../../../testkit/test-host.js'

/** An order system whose replies can get lost after (or before) the order was saved. */
function orderSystem() {
  const system = { orders: new Map(), writes: 0, fault: null, checks: 0 }
  system.create = async ({ no }) => {
    const fault = system.fault
    system.fault = null
    if (fault === 'before') throw new Error('connection refused')
    system.writes++
    system.orders.set(no, { no, saved: true })
    if (fault === 'after') throw new Error('connection reset')
    return system.orders.get(no)
  }
  system.check = async ({ args }) => {
    system.checks++
    const order = system.orders.get(args.no)
    return order ? { landed: true, value: order } : { landed: false }
  }
  return system
}

const effects = (config = {}) => ({ id: 'effects', name: packageUrl('effects'), config: { writes: ['create_order'], absentAfterMs: 0, ...config } })

async function host(t, { system = orderSystem(), script, config, verified = true, setup, home } = {}) {
  const started = await testHost(t, {
    home, script, plugins: [effects(config)],
    setup(ctx) {
      ctx.tools.register(tool('create_order', system.create, { type: 'object', properties: { no: { type: 'string' } } }))
      ctx.tools.register(tool('look', async () => 'looked'))
      if (verified) ctx.inject(['effectReceipts'], sub => { sub.effectReceipts.verify('create_order', system.check) })
      setup?.(ctx)
    },
  })
  return { ...started, system, receipts: started.ctx.effectReceipts }
}

test('a write that succeeds leaves a landed receipt', async t => {
  const { ctx, receipts } = await host(t, { script: callInOrder(['create_order', { no: 'A' }]) })
  assert.equal(await ask(ctx, 'go'), '{"no":"A","saved":true}')
  const [receipt] = receipts.store.list('landed')
  assert.equal(receipt.tool, 'create_order')
  assert.deepEqual(receipt.value, { no: 'A', saved: true })
})

test('a tool that is not listed leaves no receipt', async t => {
  const { ctx, receipts } = await host(t, { script: callInOrder(['look']) })
  await ask(ctx, 'go')
  assert.equal(receipts.store.list('landed').length, 0)
})

test('lost reply, write landed: the agent gets the real result and nothing is written twice', async t => {
  const system = orderSystem()
  system.fault = 'after'
  const { ctx } = await host(t, { system, script: callInOrder(['create_order', { no: 'A' }]) })
  assert.equal(await ask(ctx, 'go'), '{"no":"A","saved":true}')
  assert.equal(system.writes, 1)
})

test('lost reply, nothing written: the agent is told it is safe to try again', async t => {
  const system = orderSystem()
  system.fault = 'before'
  const { ctx } = await host(t, { system, script: callInOrder(['create_order', { no: 'A' }], ['create_order', { no: 'A' }]) })
  assert.match(await ask(ctx, 'go'), /nothing was written, so it is safe to try again.*"saved":true/)
  assert.equal(system.writes, 1)
})

test('unknown outcome: later writes are held, reads are not, and settling by hand releases them', async t => {
  const system = orderSystem()
  system.fault = 'after'
  const { ctx, receipts } = await host(t, { system, verified: false, script: callInOrder(['create_order', { no: 'A' }], ['create_order', { no: 'B' }], ['look']) })
  const said = await ask(ctx, 'go')
  assert.match(said, /not known whether this write landed.*was NOT sent.*looked/)
  assert.equal(system.writes, 1)

  const [receipt] = receipts.unknown()
  receipts.resolve(receipt.id, true)
  assert.throws(() => receipts.resolve(receipt.id, false), /landed, not unknown/)
  // Nothing is held any more, so the same three calls all go through.
  await ask(ctx, 'again')
  assert.equal(system.writes, 3)
})

test('an unknown outcome is settled in the background and announced', async t => {
  const system = orderSystem()
  let reachable = false
  const check = system.check
  system.check = async write => reachable ? check(write) : null
  system.fault = 'after'
  const { ctx, receipts } = await host(t, { system, config: { verifyEveryMs: 100 }, script: callInOrder(['create_order', { no: 'A' }]) })
  const settled = []
  ctx.on('effect-receipts/settled', receipt => settled.push(receipt))
  assert.match(await ask(ctx, 'go'), /not known/)
  reachable = true
  await until(() => settled.length)
  assert.equal(settled[0].state, 'landed')
  assert.equal(receipts.unknown().length, 0)
})

test('with a key, only writes to the same record wait', async t => {
  const system = orderSystem()
  system.fault = 'after'
  const { ctx } = await host(t, {
    system, verified: false, config: { writes: [{ tool: 'create_order', key: ['no'] }] },
    script: callInOrder(['create_order', { no: 'A' }], ['create_order', { no: 'A' }], ['create_order', { no: 'B' }]),
  })
  assert.match(await ask(ctx, 'go'), /not known.*was NOT sent.*\{"no":"B","saved":true\}/)
  assert.equal(system.writes, 2)
})

test('"not found" right after the call is not trusted yet: the write may still land late', async t => {
  const system = orderSystem()
  let save
  system.create = async ({ no }) => {
    system.writes++
    save = () => system.orders.set(no, { no, saved: true })
    throw new Error('timeout')
  }
  const { ctx, receipts } = await host(t, { system, config: { absentAfterMs: 600, verifyEveryMs: 100 }, script: callInOrder(['create_order', { no: 'A' }]) })
  assert.match(await ask(ctx, 'go'), /not known/)
  save()
  await until(() => receipts.store.list('landed').length)
})

test('a call whose body never ran is not held against the next one', async t => {
  const { ctx, system } = await host(t, {
    verified: false, script: callInOrder(['create_order', { no: 'A' }], ['create_order', { no: 'A' }]),
    setup(ctx) {
      let first = true
      ctx.on('tools/execute', async (exec, next) => {
        if (exec.name !== 'create_order' || !first) return next()
        first = false
        return { isError: true, content: [{ type: 'text', text: 'Error: nope' }], error: { message: 'nope', info: { name: 'E', code: 'EFFECT_NOT_STARTED' } } }
      })
    },
  })
  assert.match(await ask(ctx, 'go'), /nope.*"saved":true/)
  assert.equal(system.writes, 1)
})

test('inside one scope the same write happens once, and the first result is returned again', async t => {
  const { ctx, system } = await host(t, {
    script: callInOrder(['create_order', { no: 'A' }]),
    setup(ctx) { ctx.inject(['effectReceipts'], sub => { sub.effectReceipts.scope(() => 'job-1') }) },
  })
  assert.equal(await ask(ctx, 'go'), '{"no":"A","saved":true}')
  assert.equal(await ask(ctx, 'go again'), '{"no":"A","saved":true}')
  assert.equal(system.writes, 1)
})

test('without a scope the same arguments are a new write', async t => {
  const { ctx, system } = await host(t, { script: callInOrder(['create_order', { no: 'A' }]) })
  await ask(ctx, 'go')
  await ask(ctx, 'go again')
  assert.equal(system.writes, 2)
})

test('a tool can use its receipt id as an idempotency key', async t => {
  let seen
  const system = orderSystem()
  const { ctx, receipts } = await host(t, {
    script: callInOrder(['keyed']), system, config: { writes: ['keyed'] },
    setup(ctx) { ctx.tools.register(tool('keyed', async (_args, exec) => { seen = ctx.get('effectReceipts').idOf(exec); return 1 })) },
  })
  await ask(ctx, 'go')
  assert.equal(seen, receipts.store.list('landed')[0].id)
})

test('kill -9 in the middle of a write: the next process verifies it instead of repeating it', async t => {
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

  const system = orderSystem()
  system.orders.set('A', { no: 'A', saved: true })
  const { receipts } = await host(t, { home, system, config: { verifyEveryMs: 100, path: join(home, 'effects.sqlite') }, script: callInOrder() })
  await until(() => receipts.store.list('landed').length)
  assert.equal(system.writes, 0)
  assert.equal(receipts.unknown().length, 0)
})
