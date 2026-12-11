import type { Context, Service } from '@deepseek-ai/cordis'

export interface Message {
  id: string
  key: string
  channel: string
  to: string
  text: string
  data?: any
  urgent: boolean
  state: 'pending' | 'sending' | 'unknown' | 'sent' | 'failed'
  attempts: number
  createdAt: number
  endedAt?: number
  receipt?: any
  error?: string
}

export interface Channel {
  /** Resolves once the message went out. Throw `NotSentError` when it certainly did not; any other error is uncertain. */
  send(message: { id: string, to: string, text: string, data?: any, signal: AbortSignal }): Promise<any>
  /** The service ignores a second message with the same `id`: for ever, or for this many milliseconds. */
  idempotent?: true | number
  /** Whether a message went out; null when it cannot tell. */
  check?(message: Message): Promise<boolean | null>
}

export interface Config {
  path?: string
  quietHours?: string
  timeZone?: string
  pollMs?: number
  sendTimeoutMs?: number
  retryMs?: number
  giveUpAfterMs?: number
  failureText?: string
  keepDays?: number
}

export declare class NotSentError extends Error {
  constructor(message: string, options?: { permanent?: boolean, cause?: unknown })
}

export declare class Outbox extends Service {
  constructor(ctx: Context, config?: Config)
  channel(name: string, channel: Channel): () => void
  /** Queue a message. The same `key` is only ever sent once. */
  send(message: { key: string, channel: string, to: string, text: string, data?: any, urgent?: boolean, incident?: string }): { message?: Message, duplicate: boolean, suppressed: boolean }
  clear(incident: string, to?: { channel?: string, to?: string }): number
  message(id: string): Message | undefined
  list(filter?: { state?: Message['state'], limit?: number }): Message[]
  resolve(id: string, sent: boolean): Message
  flush(): Promise<void>
}

declare module '@deepseek-ai/cordis' {
  interface Context { outbox: Outbox }
  interface Events {
    'outbox/sent'(message: Message): void
    'outbox/failed'(message: Message): void
    'outbox/unknown'(message: Message): void
  }
}

export declare const name: string
export declare const Config: any
export declare function apply(ctx: Context, config?: Config): void
