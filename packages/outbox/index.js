/** dsh-outbox: messages an agent sends to people.
 *
 * A message is on disk before anyone tries to send it. It is sent until it is known to have gone out, and it is
 * never sent again when that is uncertain, unless the channel can tell repeats apart or look the message up. */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MessageStore } from './store.js'
import { quietHours } from './quiet.js'

export const name = 'dsh-outbox'

export const Config = z.object({
  path: z.string().description('Message database. Defaults to outbox.sqlite in the DSH home.'),
  quietHours: z.string().description('Window such as `22:00-08:00` in which only urgent messages and replies go out.'),
  timeZone: z.string().description('Time zone of the quiet hours, such as `Asia/Shanghai`. Defaults to the machine\'s own.'),
  pollMs: z.natural().min(20).default(1_000).description('How often waiting messages are looked at.'),
  sendTimeoutMs: z.natural().default(30_000).description('Time limit of one attempt.'),
  retryMs: z.natural().default(2_000).description('Pause after the first failed attempt; it doubles up to five minutes.'),
  giveUpAfterMs: z.natural().default(86_400_000).description('How long a message is worth sending.'),
  failureText: z.string().default('I could not finish this request: {error}').description('What people are told when their job failed. `{error}` is replaced.'),
  keepDays: z.natural().default(30).description('How long sent messages are kept.'),
})

const FAILED = 'work-failed:'

/** Throw from `channel.send` when the message certainly did not go out, so that it can be tried again.
 * With `permanent`, it is given up on instead. */
export class NotSentError extends Error {
  constructor(message, { permanent = false, ...options } = {}) {
    super(message, options)
    this.name = 'NotSentError'
    this.notSent = true
    this.permanent = permanent
  }
}

export class Outbox extends Service {
  constructor(ctx, config = {}) {
    super(ctx, 'outbox')
    this._host = ctx
    this._config = Config(config)
    this._quiet = quietHours(this._config.quietHours, this._config.timeZone || undefined)
    this.store = new MessageStore(this._config.path || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'outbox.sqlite'))
    this._channels = new Map()
    this._pass = null
    this._again = false
    this._stopping = new AbortController()
    this.store.prune(this._config.keepDays * 86_400_000)

    const timer = setInterval(() => void this.flush(), this._config.pollMs)
    ctx.effect(() => async () => {
      clearInterval(timer)
      this._stopping.abort(new Error('shutting down'))
      await this._pass
      this.store.close()
    }, 'dsh-outbox')
    ctx.inject(['workQueue'], sub => { sub.workQueue.onSettled(job => this._reply(job)) })
  }

  /** Register how messages are sent.
   * @param {string} name
   * @param {object} channel
   * @param {(message: {id: string, to: string, text: string, data?: any, signal: AbortSignal}) => Promise<any>} channel.send
   *   Resolves once the message went out. Throw `NotSentError` when it certainly did not; any other error is uncertain.
   * @param {true|number} [channel.idempotent] the service ignores a second message with the same `id`: for ever, or for this many ms
   * @param {(message: object) => Promise<boolean|null>} [channel.check] whether a message went out; null when it cannot tell
   * @returns {() => void} */
  channel(name, channel) {
    return this.ctx.effect(() => {
      if (this._channels.has(name)) throw new Error(`Channel ${name} is already registered`)
      this._channels.set(name, channel)
      void this.flush()
      return () => { this._channels.delete(name) }
    })
  }

  /** Queue a message. The same `key` is only ever sent once.
   * @param {object} message
   * @param {string} message.key your id for it
   * @param {string} message.channel
   * @param {string} message.to
   * @param {string} message.text
   * @param {any} [message.data] passed to the channel as it is
   * @param {boolean} [message.urgent] goes out during quiet hours too
   * @param {string} [message.incident] one message per recipient until `clear(incident)`, however many are queued */
  send(message) {
    for (const field of ['key', 'channel', 'to', 'text']) {
      if (typeof message[field] !== 'string' || !message[field]) throw new TypeError(`send() needs a non-empty ${field}`)
    }
    const added = this.store.add(message)
    if (added.message && !added.duplicate) void this.flush()
    return added
  }

  /** An incident is over: the next one may be reported again. */
  clear(incident, to) { return this.store.clearIncident(incident, to) }

  message(id) { return this.store.get(id) }
  list(filter) { return this.store.list(filter) }

  /** Settle a message whose fate is unknown. One that did not go out is sent again. */
  resolve(id, sent) {
    const message = this.store.get(id)
    if (message?.state !== 'unknown') throw new Error(`Message ${id} is ${message?.state ?? 'not there'}, not unknown`)
    if (sent) return this._ended('sent', this.store.sent(id))
    this.store.retry(id, 0)
    void this.flush()
    return this.store.get(id)
  }

  /** Send everything that can go out now. */
  flush() {
    if (this._pass) { this._again = true; return this._pass }
    this._pass = (async () => {
      do {
        this._again = false
        try {
          this.store.recover()
          await this._settleUnknown()
          await this._sendPending()
        } catch (error) { this._host.get('logger')?.warn?.(`dsh-outbox: ${error.stack ?? error}`) }
      } while (this._again && !this._stopping.signal.aborted)
    })().finally(() => { this._pass = null })
    return this._pass
  }

  async _settleUnknown() {
    await Promise.all(this.store.open('unknown').map(async message => {
      const channel = this._channels.get(message.channel)
      if (!channel || message.nextAt > this.store.now()) return
      if (this._repeatable(channel, message)) return this.store.retry(message.id, 0)
      if (!channel.check) return
      let went = null
      try { went = await channel.check(message) } catch { /* asked again below */ }
      if (this.store.get(message.id).state !== 'unknown') return
      if (went === true) this._ended('sent', this.store.sent(message.id))
      else if (went === false) this.store.retry(message.id, 0)
      else this.store.later(message.id, this.store.now() + this._backoff(message))
    }))
  }

  async _sendPending() {
    const now = this.store.now()
    const quiet = this._quiet(now)
    const lines = new Map()
    for (const message of this.store.open('pending')) {
      if (!this._channels.has(message.channel)) continue
      const line = JSON.stringify([message.channel, message.to])
      if (!lines.has(line)) lines.set(line, [])
      lines.get(line).push(message)
    }
    // One recipient's messages go out in order; recipients do not wait for each other.
    await Promise.all([...lines.values()].map(async messages => {
      for (const message of messages) {
        if (quiet && !message.urgent) continue
        if (message.nextAt > this.store.now() || this._stopping.signal.aborted) return
        if (!await this._sendOne(message)) return
      }
    }))
  }

  /** Returns whether later messages to the same recipient may go out now. */
  async _sendOne(message) {
    const channel = this._channels.get(message.channel)
    const { giveUpAfterMs, sendTimeoutMs } = this._config
    if (this.store.now() - message.createdAt > giveUpAfterMs) {
      this._ended('failed', this.store.failed(message.id, message.error ?? 'it could not be sent in time'))
      return true
    }
    if (!channel || !this.store.take(message.id)) return false
    const limit = AbortSignal.any([this._stopping.signal, AbortSignal.timeout(sendTimeoutMs)])
    try {
      const { id, to, text, data } = message
      const receipt = await this._within(limit, channel.send({ id, to, text, data, signal: limit }))
      this._ended('sent', this.store.sent(message.id, receipt))
      return true
    } catch (error) {
      const now = this.store.get(message.id)
      const problem = String(error?.message ?? error)
      if (error?.permanent) { this._ended('failed', this.store.failed(message.id, problem)); return true }
      if (error?.notSent || this._repeatable(channel, now)) {
        this.store.retry(message.id, this.store.now() + this._backoff(now), problem)
        return false
      }
      this._emit('unknown', this.store.unknown(message.id, problem))
      return true
    }
  }

  /** A channel that ignores the signal must not hold up every other message. */
  _within(signal, promise) {
    return new Promise((resolve, reject) => {
      const stop = () => reject(signal.reason)
      if (signal.aborted) stop()
      signal.addEventListener('abort', stop, { once: true })
      Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
    })
  }

  _repeatable(channel, message) {
    if (typeof channel.idempotent === 'number') return this.store.now() - message.firstTriedAt < channel.idempotent
    return channel.idempotent === true
  }

  _backoff(message) { return Math.min(300_000, this._config.retryMs * 2 ** Math.min(message.attempts - 1, 10)) }

  _ended(state, message) { this._emit(state, message); return message }
  _emit(what, message) { this._host.emit('outbox/' + what, message) }

  /** Send a job's answer to whoever asked for it. */
  _reply(job) {
    if (!job.reply) return
    const { channel, to, urgent = true, ...data } = job.reply
    const message = { key: 'job:' + job.id, channel, to, urgent, data: { ...data, job: job.id } }
    if (job.state === 'done') {
      this.store.clearIncidents(FAILED, { channel, to })
      this.send({ ...message, text: job.result })
    } else {
      // When everything fails for one reason, people hear about it once, not once per request.
      this.send({ ...message, text: this._config.failureText.replace('{error}', () => job.error), incident: FAILED + job.error })
    }
  }
}

export function apply(ctx, config) {
  ctx.plugin(Outbox, config)
}
