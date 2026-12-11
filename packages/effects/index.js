/** dsh-effects: write receipts for DeepSeek Harness tools.
 *
 * A tool call that times out, loses its reply or dies with the process may or may not have written something.
 * This plugin records every write before it is dispatched, stops conflicting writes while one outcome is unknown,
 * finds out what happened by reading back, and only then lets the agent continue. */
import { join } from 'node:path'
import { homedir } from 'node:os'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { ReceiptStore, canonical } from './store.js'

export const name = 'dsh-effects'
export const inject = ['tools']

const Rule = z.object({
  tool: z.string().required().description('Tool name; `*` matches any run of characters.'),
  group: z.string().description('Writes in one group wait for each other. Defaults to the tool name.'),
  key: z.array(String).description('Argument names that identify the record being written. Writes to different records do not wait for each other.'),
  errorMeans: z.union(['unknown', 'not-written']).default('unknown').description('Whether an error from this tool proves that nothing was written.'),
  notWritten: z.array(String).default([]).description('Error codes that prove nothing was written.'),
})

export const Config = z.object({
  path: z.string().description('Receipt database. Defaults to effects.sqlite in the DSH home.'),
  writes: z.array(z.union([z.string(), Rule])).default([]).description('Tools that change something outside the conversation.'),
  verifyTimeoutMs: z.natural().default(15_000).description('Time limit of one read-back.'),
  verifyEveryMs: z.natural().min(100).default(5_000).description('How often unknown writes are checked again.'),
  absentAfterMs: z.natural().default(3_000).description('A write is only declared absent this long after its call ended, in case it lands late.'),
  keepDays: z.natural().default(90).description('How long settled receipts are kept.'),
})

/** Outcomes dsh itself reports for calls whose body never ran, plus the code a tool may throw to say so. */
const NEVER_RAN = new Set(['ABORTED_BEFORE_DISPATCH', 'INVALID_ARGS', 'UNKNOWN_TOOL', 'TOOL_EXECUTOR_UNAVAILABLE', 'EFFECT_NOT_STARTED'])

const matcher = pattern => {
  const regex = new RegExp('^' + pattern.split('*').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$')
  return tool => regex.test(tool)
}

export const defaultPath = file => join(process.env.DSH_HOME || join(homedir(), '.dsh'), file)

function failed(code, message) {
  return { isError: true, error: { message, info: { name: 'EffectError', code } }, content: [{ type: 'text', text: 'Error: ' + message }] }
}

const brief = receipt => `${receipt.tool}(${canonical(receipt.args).slice(0, 300)}) [receipt ${receipt.id}]`

export class EffectReceipts extends Service {
  constructor(ctx, config = {}) {
    super(ctx, 'effectReceipts')
    this._config = Config(config)
    this._rules = this._config.writes.map(rule => typeof rule === 'string' ? Rule({ tool: rule }) : rule)
      .map(rule => ({ ...rule, matches: matcher(rule.tool) }))
    this.store = new ReceiptStore(this._config.path || defaultPath('effects.sqlite'))
    this._verifiers = []
    this._ids = new WeakMap()
    this._answered = new Map()
    this._checking = new Map()
    this._emit = receipt => ctx.emit('effect-receipts/settled', receipt)
    this.store.prune(this._config.keepDays * 86_400_000)

    ctx.on('tools/execute', (exec, next) => this._around(exec, next))
    ctx.on('agent/pre-step', async ({ agent }, next) => {
      // Results returned before this step are in the session log once the step may begin: a crash cannot lose them now.
      const answered = this._answered.get(agent.session.id)
      const ids = answered ? [...answered] : []
      const decision = await next()
      if (ids.length) {
        this.store.told(ids)
        for (const id of ids) answered.delete(id)
        if (!answered.size) this._answered.delete(agent.session.id)
      }
      return decision
    })
    const timer = setInterval(() => this.reconcile().catch(error => ctx.get('logger')?.warn?.(`dsh-effects: ${error.stack ?? error}`)), this._config.verifyEveryMs)
    ctx.effect(() => async () => {
      clearInterval(timer)
      await Promise.allSettled(this._checking.values())
      this.store.told([...this._answered.values()].flatMap(ids => [...ids]))
      this.store.close()
    }, 'dsh-effects')
    ctx.inject(['commands'], sub => this._registerCommand(sub))
  }

  /** Register how to find out whether a write landed. The check must only read.
   * @param {string} tool tool name; `*` matches any run of characters
   * @param {(write: {id: string, args: any, signal: AbortSignal}) => Promise<{landed: true, value?: any, evidence?: string}|{landed: false, reason?: string}|null>} check
   *   `value` is what the tool itself would have returned. Return null when the read proves nothing either way.
   * @returns {() => void} removes the check again; unloading the calling plugin does so too */
  verify(tool, check) {
    const entry = { matches: matcher(tool), check }
    return this.ctx.effect(() => {
      this._verifiers.push(entry)
      return () => { this._verifiers.splice(this._verifiers.indexOf(entry), 1) }
    })
  }

  /** The receipt id of a running call: pass it to your API as the idempotency key. Undefined for uncovered tools. */
  idOf(exec) { return this._ids.get(exec?.token) }

  /** Writes whose outcome is not known yet. */
  unknown() { return this.store.list('unknown') }

  /** Settle a write by hand, when nothing can verify it. */
  resolve(id, landed, note = 'settled by hand') {
    const receipt = this.store.get(id)
    if (!receipt) throw new Error(`No write receipt ${id}`)
    if (receipt.state !== 'unknown') throw new Error(`Receipt ${id} is ${receipt.state}, not unknown`)
    return this._settled(landed ? this.store.landed(id) : this.store.absent(id, note))
  }

  /** Check every unknown write that is due. */
  async reconcile() {
    this.store.recover()
    await Promise.all(this.store.due().map(receipt => this._check(receipt)))
  }

  _settled(receipt) { this._emit(receipt); return receipt }

  /** Read back one unknown write. Returns its receipt, settled if the read proved anything. */
  _check(receipt, signal) {
    const running = this._checking.get(receipt.id)
    if (running) return running
    const checking = (async () => {
      const verifier = this._verifiers.find(v => v.matches(receipt.tool))
      if (!verifier) { this.store.inconclusive(receipt.id); return receipt }
      let outcome, problem
      try {
        const limit = AbortSignal.timeout(this._config.verifyTimeoutMs)
        outcome = await verifier.check({ id: receipt.id, args: receipt.args, signal: signal ? AbortSignal.any([signal, limit]) : limit })
      } catch (error) { problem = 'verification failed: ' + error.message }
      // Somebody may have settled it by hand while the read was running.
      const current = this.store.get(receipt.id)
      if (current?.state !== 'unknown') return current
      if (outcome?.landed === true) return this._settled(this.store.landed(receipt.id, outcome.value))
      if (outcome?.landed === false) {
        const wait = current.endedAt + this._config.absentAfterMs - this.store.now()
        if (wait <= 0) return this._settled(this.store.absent(receipt.id, outcome.reason ?? 'verified: not written'))
        problem = 'not found yet'
      }
      this.store.inconclusive(receipt.id, problem)
      return this.store.get(receipt.id)
    })().finally(() => this._checking.delete(receipt.id))
    this._checking.set(receipt.id, checking)
    return checking
  }

  async _around(exec, next) {
    const rule = this._rules.find(r => r.matches(exec.name))
    if (!rule) return next()
    const sessionId = exec.agent?.session?.id
    const picked = rule.key?.map(k => exec.arguments?.[k])
    const write = { tool: exec.name, group: rule.group ?? exec.name, args: exec.arguments, sessionId, answered: this._answered.get(sessionId),
      key: picked?.length && picked.every(v => v !== undefined && v !== null) ? canonical(picked) : null }

    let start = this.store.begin(write)
    if (start.blocked) {
      // Most unknown outcomes can be settled right now, and then the agent never notices.
      await Promise.all(start.blocked.map(receipt => this._check(receipt, exec.signal)))
      if (exec.signal.aborted) return failed('ABORTED_BEFORE_DISPATCH', 'tool call aborted before dispatch')
      start = this.store.begin(write)
    }
    if (start.landed) return this._landedResult(start.landed, { earlier: true })
    if (start.busy) return failed('EFFECT_IN_PROGRESS', `The same ${exec.name} call is still running, so it was not sent again. Wait for its result; if another one is wanted, call again after that.`)
    if (start.blocked) return failed('EFFECT_UNKNOWN',
      `This ${exec.name} call was NOT sent. Earlier writes have an unknown outcome and are being verified: ${start.blocked.map(brief).join('; ')}. `
      + 'Do not retry in a loop and do not report this write as done. Reading is still allowed; tell the user it is not written yet.')

    const { id } = start.go
    this._ids.set(exec.token, id)
    let result
    try { result = await next() }
    catch (error) {
      this.store.unknown(id, String(error?.message ?? error))
      throw error
    }
    if (!result.isError) {
      this._answer(this.store.landed(id, result.value))
      return result
    }
    const code = result.error?.info?.code
    if (NEVER_RAN.has(code) || rule.errorMeans === 'not-written' || rule.notWritten.includes(code)) {
      this.store.absent(id, result.error?.message)
      return result
    }
    const receipt = await this._check(this.store.unknown(id, result.error?.message), exec.signal)
    if (receipt.state === 'landed') return this._landedResult(receipt)
    const text = result.error?.message ?? 'the call failed'
    return receipt.state === 'absent'
      ? failed('EFFECT_NOT_WRITTEN', `${text}. Verified by reading back: nothing was written, so it is safe to try again.`)
      : failed('EFFECT_UNKNOWN', `${text}. It is not known whether this write landed; it is being verified. Do not repeat it and do not report it as done or as failed.`)
  }

  /** Remember that the agent is being given this result. Until that is on disk, a crash would make it ask again. */
  _answer({ id, sessionId }) {
    if (!this._answered.has(sessionId)) this._answered.set(sessionId, new Set())
    this._answered.get(sessionId).add(id)
  }

  /** The result of a write that landed although its own call could not say so. */
  _landedResult(receipt, { earlier = false } = {}) {
    this._answer(receipt)
    const note = `This ${receipt.tool} call was not sent: the same call, made at ${new Date(receipt.createdAt).toISOString()}, had landed after all`
    if (receipt.value === undefined) return failed('EFFECT_LANDED', `${earlier ? note : `${receipt.tool} landed after all`}. Treat it as done. If another one is wanted, call again.`)
    // The value goes through the tool's own output schema and renderer, so it reads like the original result.
    return { isError: false, value: receipt.value, content: [], ...earlier && { additionalContexts: [createUserMessage({
      source: { kind: 'dsh-effects' },
      content: [{ type: 'text', text: `[dsh-effects] ${note}, and the result above is its result. If another one is wanted, call again.` }],
    })] } }
  }

  _registerCommand(ctx) {
    ctx.commands.register({
      name: 'effects',
      description: 'List writes with an unknown outcome, or settle one by hand',
      input: { hint: '[landed|absent <receipt id>]' },
      handler: ({ rawInput }) => {
        const [verb, id] = rawInput.trim().split(/\s+/)
        try {
          if (verb === 'landed' || verb === 'absent') {
            this.resolve(id, verb === 'landed')
            return { kind: 'success', text: `Receipt ${id} settled: ${verb}.` }
          }
        } catch (error) { return { kind: 'error', text: error.message } }
        if (verb) return { kind: 'error', text: 'Usage: /effects, /effects landed <id>, /effects absent <id>' }
        const open = this.unknown()
        return { kind: 'success', text: open.length
          ? 'Writes with an unknown outcome:\n' + open.map(r => `- ${brief(r)}: ${r.reason ?? 'no reason recorded'}`).join('\n')
          : 'No write has an unknown outcome.' }
      },
    })
  }
}

export function apply(ctx, config) {
  ctx.plugin(EffectReceipts, config)
}
