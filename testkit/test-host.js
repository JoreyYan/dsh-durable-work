import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { startHost } from './host.js'
import { hooks } from './hooks.js'

const file = path => new URL(path, import.meta.url).href
export const packageUrl = name => file(`../packages/${name}/index.js`)

const closers = new Map()

/** A home directory that goes away after the test, once every host using it has closed. */
export function tempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'durable-work-'))
  closers.set(home, [])
  t.after(async () => {
    for (const close of closers.get(home)) await close()
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  return home
}

/** Boot a host for one test. `script` plays the model; `setup` registers tools on the context. */
export async function testHost(t, { home = tempHome(t), script, setup, plugins = [] }) {
  hooks.script = script
  hooks.setup = setup
  const ctx = await startHost({ home, script: file('./hook-script.js'), plugins: [...plugins, { id: 'test-hooks', name: file('./hook-plugin.js') }] })
  let open = true
  const close = async () => { if (open) { open = false; await ctx.fiber.dispose() } }
  closers.get(home)?.push(close)
  return { ctx, home, close }
}

export const tool = (name, execute, parameters = { type: 'object', properties: {} }) => ({
  name, description: name, parameters, execute,
  output: { schema: {}, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
})

/** Say something to a fresh agent and wait for it to finish. Returns the final text. */
export async function ask(ctx, text) {
  const handle = await ctx.agents.create({ sessionId: crypto.randomUUID(), agentOptions: { provider: 'replay', model: 'replay' }, meta: { cwd: process.cwd() } })
  handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
  await handle.agent.whenIdle()
  const events = handle.agent.session.snapshotEvents()
  await handle.dispose()
  const said = events.findLast(e => e.type === 'assistant/message')
  return said?.data.message.content.filter(c => c.type === 'text').map(c => c.text).join('')
}

/** A model that calls the listed tools in order, then repeats everything the tools answered. */
export const callInOrder = (...calls) => rows => {
  const answers = rows.filter(r => r.role === 'tool').map(r => r.text)
  const next = calls[answers.length]
  return next ? { tool: next[0], args: next[1] ?? {} } : { text: answers.join(' | ') }
}

export async function until(check, ms = 8_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error('Timed out waiting for: ' + check)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}
