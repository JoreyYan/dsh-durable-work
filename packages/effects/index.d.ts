import type { Context, Service } from '@deepseek-ai/cordis'

export interface Receipt {
  id: string
  tool: string
  group: string
  key: string | null
  state: 'running' | 'unknown' | 'landed' | 'absent'
  args: any
  value?: any
  reason?: string
  sessionId?: string
  createdAt: number
  endedAt?: number
}

/** `null` means the read proves nothing either way; it is tried again later. */
export type Verdict = { landed: true, value?: any, evidence?: string } | { landed: false, reason?: string } | null

export interface WriteRule {
  tool: string
  group?: string
  key?: string[]
  identity?: 'auto' | 'call' | 'args'
  errorMeans?: 'unknown' | 'not-written'
  notWritten?: string[]
}

export interface Config {
  path?: string
  writes?: (string | WriteRule)[]
  verifyTimeoutMs?: number
  verifyEveryMs?: number
  absentAfterMs?: number
  keepDays?: number
}

export declare class EffectReceipts extends Service {
  constructor(ctx: Context, config?: Config)
  /** Register how to find out whether a write landed. The check must only read. */
  verify(tool: string, check: (write: { id: string, args: any, signal: AbortSignal }) => Promise<Verdict>): () => void
  /** Tell which piece of work a call belongs to. Inside one scope the same write happens at most once. */
  scope(scopeOf: (exec: any) => string | undefined): () => void
  /** The receipt id of a running call: pass it to your API as the idempotency key. */
  idOf(exec: { token: unknown }): string | undefined
  unknown(): Receipt[]
  resolve(id: string, landed: boolean, note?: string): Receipt
  reconcile(): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context { effectReceipts: EffectReceipts }
  interface Events { 'effect-receipts/settled'(receipt: Receipt): void }
}

export declare const name: string
export declare const inject: string[]
export declare const Config: any
export declare function apply(ctx: Context, config?: Config): void
