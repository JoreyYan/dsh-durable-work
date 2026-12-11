/** dsh-work-queue: a durable inbox for agents.
 *
 * Anything that wants an agent's attention (a chat message, a webhook, a timer, another system) becomes a job.
 * The job is on disk before accept() returns. It runs in the conversation of whoever asked, survives a crash,
 * and is finished exactly once: if the answer is already in the session log, the model is not asked again. */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { JobStore } from './store.js'
import { turnOf, failureOf } from './turn.js'

export const name = 'dsh-work-queue'
export const inject = ['agents', 'sessions', 'sessionPersistence']

export const Config = z.object({
  path: z.string().description('Job database. Defaults to work-queue.sqlite in the DSH home.'),
  lanes: z.dict(z.natural().min(1)).default({ chat: 2, background: 1 }).description('How many jobs each lane runs at once. Lanes never wait for each other; the first one is the default.'),
  agent: z.object({
    provider: z.string(), model: z.string(), reasoningEffort: z.string(), maxTokens: z.natural(),
    cwd: z.string().description('Working directory of the conversations. Defaults to the DSH home.'),
  }).default({}).description('Which model works on the jobs. Defaults to the model chosen in DSH.'),
  leaseMs: z.natural().min(1_000).default(60_000).description('A job not renewed for this long is considered stalled and runs again.'),
  pollMs: z.natural().min(20).default(1_000).description('How often due jobs are looked for.'),
  turnTimeoutMs: z.natural().min(1_000).default(600_000).description('Time limit of one attempt.'),
  maxAttempts: z.natural().min(1).default(3).description('How often a job is tried before it fails.'),
  retryMs: z.natural().default(15_000).description('Pause before the next attempt.'),
  idleMs: z.natural().default(600_000).description('How long an idle conversation stays loaded.'),
  keepDays: z.natural().default(30).description('How long finished jobs are kept.'),
})

const CONTINUE = 'The previous attempt at the request above was interrupted. Continue it now. '
  + 'Results already shown above still count. Where the outcome of a call is unknown, find out before repeating it.'

const text = value => [{ type: 'text', text: value }]

export class WorkQueue extends Service {
  constructor(ctx, config = {}) {
    super(ctx, 'workQueue')
    this._host = ctx
    this._config = Config(config)
    this._lanes = new Map(Object.entries(this._config.lanes).map(([lane, slots]) => [lane, { slots, jobs: new Set() }]))
    this._home = process.env.DSH_HOME || join(homedir(), '.dsh')
    this.store = new JobStore(this._config.path || join(this._home, 'work-queue.sqlite'))
    this._agents = new Map()
    this._gates = new Set()
    this._handlers = new Set()
    this._composers = new Set()
    this._announcing = null
    this._stopping = false
    this.store.prune(this._config.keepDays * 86_400_000)

    const timer = setInterval(() => this._tick(), this._config.pollMs)
    ctx.effect(() => async () => {
      this._stopping = true
      clearInterval(timer)
      for (const { agent } of this._agents.values()) agent.cancel({ kind: 'disposed' })
      await Promise.allSettled([...this._lanes.values()].flatMap(lane => [...lane.jobs]))
      await this._announcing
      await Promise.allSettled([...this._agents.values()].map(entry => entry.handle?.dispose()))
      this.store.close()
    }, 'dsh-work-queue')
    // Inside one job, dsh-effects performs the same write at most once, however often the job is retried.
    ctx.inject(['effectReceipts'], sub => { sub.effectReceipts.scope(exec => {
      const job = exec.agent && this.current(exec.agent.session.id)
      return job && 'job:' + job.id
    }) })
  }

  /** Take in one event. Returns after it is on disk, so the caller may acknowledge it.
   * @param {object} event
   * @param {string} event.user who is asking; also the conversation, unless `session` is given
   * @param {string} event.source where it came from, such as `feishu` or `github`
   * @param {string} event.eventId the sender's own id for it; a repeat of (source, eventId) is recognized
   * @param {string} event.prompt what the agent should do
   * @param {string} [event.lane] defaults to the first configured lane
   * @param {number|Date} [event.runAt] not before this time
   * @param {string} [event.session] conversation key, when it is not simply the user's own
   * @param {object} [event.context] anything you want back on the job
   * @param {{channel: string, to: string, urgent?: boolean}} [event.reply] where dsh-outbox sends the answer
   * @returns {{job: object, duplicate: boolean}} */
  accept({ user, source, eventId, prompt, lane = this._lanes.keys().next().value, runAt, ...rest }) {
    for (const [field, value] of Object.entries({ user, source, eventId, prompt })) {
      if (typeof value !== 'string' || !value) throw new TypeError(`accept() needs a non-empty ${field}`)
    }
    if (!this._lanes.has(lane)) throw new Error(`Unknown lane ${lane}; configured: ${[...this._lanes.keys()].join(', ')}`)
    if (this._stopping) throw new Error('The work queue is shutting down')
    const accepted = this.store.accept({ user, source, eventId, prompt, lane, ...rest, ...(runAt !== undefined && { runAt: +runAt }) })
    setImmediate(() => this._tick())
    return accepted
  }

  job(id) { return this.store.get(id) }
  list(filter) { return this.store.list(filter) }
  stats() { return this.store.stats() }

  /** The job a session is working on right now. */
  current(sessionId) { return this.store.running(sessionId) }

  /** Stop a job. Returns false when it had already ended. */
  cancel(id) {
    const job = this.store.get(id)
    if (!this.store.cancel(id)) return false
    if (job.state === 'running') this._agents.get(job.sessionId)?.agent.cancel({ kind: 'user' })
    return true
  }

  /** Pause the queue while `open` returns false, for example during an outage. Accepting goes on. */
  gate(open) { return this._register(this._gates, open) }

  /** Called once a job is done or failed, also when the process died before anyone could be told. It may be called
   * again for the same job if it threw or the process died meanwhile, so it must be idempotent. */
  onSettled(handler) { return this._register(this._handlers, handler) }

  /** Adjust how the agent for a job is created: return `{agentOptions?, setup?, meta?}`. */
  compose(composer) { return this._register(this._composers, composer) }

  _register(set, value) {
    return this.ctx.effect(() => {
      set.add(value)
      return () => { set.delete(value) }
    })
  }

  _tick() {
    if (this._stopping) return
    try {
      this.store.recover(this._config.maxAttempts)
      this._announce()
      for (const open of this._gates) if (!open()) return
      for (const [lane, { slots, jobs }] of this._lanes) {
        while (jobs.size < slots) {
          const job = this.store.claim(lane, this._config.leaseMs)
          if (!job) break
          const running = this._run(job).catch(error => this._warn(`working on job ${job.id}`, error)).finally(() => {
            jobs.delete(running)
            this._announce()
            setImmediate(() => this._tick())
          })
          jobs.add(running)
        }
      }
      this._unloadIdle()
    } catch (error) { this._warn('looking for work', error) }
  }

  async _run(job) {
    const { leaseMs, turnTimeoutMs, maxAttempts, retryMs } = this._config
    let agent, timeout
    const beat = setInterval(() => {
      try { if (!this.store.renew(job.id, leaseMs)) agent?.cancel({ kind: 'user' }) }
      catch (error) { this._warn(`renewing job ${job.id}`, error) }
    }, leaseMs / 3)
    try {
      agent = await this._agentFor(job)
      let answer = this._answer(agent, job.messages)
      if (!answer) {
        if (this._stopping) throw new Error('shutting down')
        if (this.store.get(job.id).state !== 'running') return
        const message = this._message(job, agent)
        timeout = setTimeout(() => agent.cancel({ kind: 'hook', reason: 'time limit' }), turnTimeoutMs)
        // An interrupted turn can leave the message queued in the session; it is being sent again here.
        agent.inbox.remove(message.id)
        agent.followup(message)
        await this._host.sessions.flush(agent.session)
        await agent.whenIdle()
        await this._host.sessions.flush(agent.session)
        answer = this._answer(agent, job.messages)
        if (!answer) throw new Error(failureOf(turnOf(agent.session.snapshotEvents(), message.id)))
      }
      this.store.complete(job.id, answer)
    } catch (error) {
      if (this._stopping) this.store.release(job.id)
      else if (job.attempts >= maxAttempts) this.store.fail(job.id, error.message)
      else this.store.retry(job.id, error.message, this.store.now() + retryMs)
    } finally {
      clearInterval(beat)
      clearTimeout(timeout)
      const entry = this._agents.get(job.sessionId)
      if (entry) entry.usedAt = Date.now()
    }
  }

  /** The finished answer to any of a job's messages, from the session log. */
  _answer(agent, messages) {
    const events = agent.session.snapshotEvents()
    for (const { id } of messages.toReversed()) {
      const answer = turnOf(events, id)?.text
      if (answer) return answer
    }
  }

  /** The message to send now. It is stored before it is sent, so a restart can find its answer. */
  _message(job, agent) {
    const last = job.messages.at(-1)
    const seen = last && turnOf(agent.session.snapshotEvents(), last.id)
    if (last && !seen) return last
    const message = last
      ? createUserMessage({ source: { kind: 'dsh-work-queue' }, content: text(CONTINUE) })
      : createUserMessage({ source: { kind: 'user' }, content: text(job.prompt) })
    job.messages.push(message)
    this.store.remember(job.id, job.messages)
    return message
  }

  async _agentFor(job) {
    const loaded = this._agents.get(job.sessionId)
    if (loaded) { loaded.usedAt = Date.now(); return loaded.agent }
    // Somebody else on this host may have the conversation open, such as the Web UI.
    const live = this._host.agents.get(job.sessionId)
    if (live) return live
    const { cwd = this._home, ...model } = this._config.agent
    const chosen = Object.fromEntries(Object.entries(model).filter(([, v]) => v !== undefined))
    const options = { agentOptions: chosen.model ? chosen : { ...this._host.get('agentDefaultModel')?.currentSelection(), ...chosen }, meta: { cwd } }
    for (const composer of this._composers) {
      const more = await composer(job) ?? {}
      Object.assign(options, more, { agentOptions: { ...options.agentOptions, ...more.agentOptions }, meta: { ...options.meta, ...more.meta } })
    }
    const { meta, ...shared } = options
    const handle = await this._host.sessionPersistence.stat(job.sessionId)
      ? await this._host.agents.resume({ ...shared, resumeSessionId: job.sessionId })
      : await this._host.agents.create({ ...shared, sessionId: job.sessionId, meta })
    this._agents.set(job.sessionId, { handle, agent: handle.agent, usedAt: Date.now() })
    return handle.agent
  }

  _unloadIdle() {
    for (const [sessionId, entry] of this._agents) {
      if (Date.now() - entry.usedAt < this._config.idleMs || this.store.running(sessionId)) continue
      this._agents.delete(sessionId)
      entry.handle.dispose().catch(error => this._warn('unloading a conversation', error))
    }
  }

  _announce() {
    if (this._announcing || !this._handlers.size) return
    this._announcing = (async () => {
      for (const job of this.store.unannounced()) {
        try {
          for (const handler of this._handlers) await handler(job)
          this.store.announced(job.id)
        } catch (error) { this._warn(`announcing job ${job.id}`, error) }
      }
    })().catch(error => this._warn('announcing jobs', error)).finally(() => { this._announcing = null })
  }

  _warn(doing, error) { this._host.get('logger')?.warn?.(`dsh-work-queue: ${doing}: ${error.stack ?? error}`) }
}

export function apply(ctx, config) {
  ctx.plugin(WorkQueue, config)
}
