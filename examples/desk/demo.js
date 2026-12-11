/** Four things that go wrong in production, done to a real host. Exits non-zero if any of them hurts. */
import { fork } from 'node:child_process'
import { rmSync, mkdirSync, appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { startWorld } from './world.js'

const home = join(import.meta.dirname, '.demo')
const record = process.argv.find(a => a.startsWith('--record='))?.slice(9)
const color = process.stdout.isTTY || process.env.FORCE_COLOR
const paint = (code, s) => color ? `\x1b[${code}m${s}\x1b[0m` : s
const bold = s => paint(1, s), dim = s => paint(90, s), red = s => paint(31, s), green = s => paint(32, s), cyan = s => paint(36, s)

const began = Date.now()
if (record) writeFileSync(record, '')
function print(line = '') {
  console.log(line)
  if (record) appendFileSync(record, JSON.stringify({ at: Date.now() - began, line }) + '\n')
}
const log = (who, line) => print(`  ${who.padEnd(8)}${line}`)

rmSync(home, { recursive: true, force: true })
mkdirSync(home, { recursive: true })
const world = await startWorld()
world.onChat = ({ to, text }) => log('agent', cyan(`→ ${to}: ${text}`))

let host, port, failures = 0
async function start() {
  host = fork(join(import.meta.dirname, 'host.js'), { env: { ...process.env, DESK_HOME: home, DESK_WORLD: world.url } })
  ;({ port } = await new Promise((resolve, reject) => { host.once('message', resolve); host.once('exit', code => reject(new Error('host exited: ' + code))) }))
}
async function kill() {
  const gone = new Promise(resolve => host.once('exit', resolve))
  host.kill('SIGKILL')
  await gone
}
const send = message => fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: JSON.stringify(message) }).then(r => r.json())
const say = (id, from, text) => { log(from, text); return send({ id, from, text }) }
const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(check, ms = 15_000) {
  for (const end = Date.now() + ms; !check();) {
    if (Date.now() > end) throw new Error('Nothing happened: ' + check)
    await pause(20)
  }
}
const answers = n => until(() => world.chat.length >= n)

function act(title) {
  world.orders.length = world.chat.length = 0
  print(); print(bold(title))
}
async function expect(orders, messages) {
  await pause(700) // Leave time for anything that should not happen.
  const ok = world.orders.length === orders && world.chat.length === messages
  if (!ok) failures++
  const n = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`
  print('  ' + (ok ? green('✔ ') : red('✘ ')) + dim(`${n(world.orders.length, 'order')}, ${n(world.chat.length, 'message')}`) + (ok ? '' : red(`  expected ${orders} and ${messages}`)))
}

await start()

act('1. The same webhook arrives twice')
await say('m1', 'Ann', 'Order 500 MX-20')
log('', dim('… and the chat platform delivers it again'))
await send({ id: 'm1', from: 'Ann', text: 'Order 500 MX-20' })
await answers(1)
await expect(1, 1)

act('2. kill -9, right after the order was saved')
world.erp = 'hangs'
const saved = new Promise(resolve => { world.onOrder = resolve })
await say('m2', 'Bob', 'Order 80 MX-30')
await saved
await kill()
log('', red('✝ host killed') + dim(' before it heard back'))
await pause(400)
await start()
log('', green('↻ host restarted'))
await answers(1)
await expect(1, 1)

act('3. The order is saved, the reply is lost, the system goes down')
world.onOrder = null
world.erp = 'loses-reply'
await say('m3', 'Ann', 'Order 200 MX-40')
await answers(1)
await say('m4', 'Bob', 'Order 10 MX-50')
await answers(2)
await pause(400)
world.erp = 'up'
log('', green('↑ order system is back'))
await answers(4)
await expect(2, 4)

act('4. The chat service is down')
world.chatDown = true
await say('m5', 'Ann', 'Order 5 MX-60')
await until(() => world.orders.length)
await pause(600)
world.chatDown = false
log('', green('↑ chat service is back'))
await answers(1)
await expect(1, 1)

print()
host.kill()
world.close()
process.exitCode = failures ? 1 : 0
