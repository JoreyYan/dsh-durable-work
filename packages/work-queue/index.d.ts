import type { Context, Service } from '@deepseek-ai/cordis'

export interface Reply { channel: string, to: string, urgent?: boolean, [extra: string]: unknown }

export interface Job {
  id: string
  user: string
  source: string
  eventId: string
  prompt: string
  lane: string
  session: string
  sessionId: string
  context?: any
  reply?: Reply
  state: 'pending' | 'running' | 'done' | 'failed' | 'cancelled'
  attempts: number
  runAt: number
  createdAt: number
  startedAt?: number
  endedAt?: number
  result?: string
  error?: string
}

export interface Event {
  user: string
  source: string
  eventId: string
  prompt: string
  lane?: string
  runAt?: number | Date
  session?: string
  context?: object
  reply?: Reply
}

export interface Config {
  path?: string
  lanes?: Record<string, number>
  agent?: { provider?: string, model?: string, reasoningEffort?: string, maxTokens?: number, cwd?: string }
  leaseMs?: number
  pollMs?: number
  turnTimeoutMs?: number
  maxAttempts?: number
  retryMs?: number
  idleMs?: number
  keepDays?: number
}

export declare class WorkQueue extends Service {
  constructor(ctx: Context, config?: Config)
  /** Take in one event. Returns after it is on disk, so the caller may acknowledge it. */
  accept(event: Event): { job: Job, duplicate: boolean }
  job(id: string): Job | undefined
  list(filter?: { state?: Job['state'], user?: string, limit?: number }): Job[]
  stats(): Record<string, { pending: number, running: number, done: number, failed: number, cancelled: number, waitP50Ms: number, waitP95Ms: number }>
  current(sessionId: string): Job | undefined
  cancel(id: string): boolean
  /** Pause the queue while `open` returns false. */
  gate(open: () => boolean): () => void
  /** At-least-once notice of done and failed jobs. The handler must be idempotent. */
  onSettled(handler: (job: Job) => void | Promise<void>): () => void
  /** Adjust how the agent for a job is created. */
  compose(composer: (job: Job) => object | void | Promise<object | void>): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context { workQueue: WorkQueue }
}

export declare const name: string
export declare const inject: string[]
export declare const Config: any
export declare function apply(ctx: Context, config?: Config): void
