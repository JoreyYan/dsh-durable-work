# dsh-outbox

Outgoing messages for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) agents. Part of [dsh-durable-work](../../README.md).

```sh
dsh plugin --profile web add @open-coo/dsh-outbox
```

```js
import { NotSentError } from '@open-coo/dsh-outbox'

export const inject = ['outbox']

export function apply(ctx) {
  ctx.outbox.channel('chat', {
    async send({ id, to, text, signal }) {
      const response = await fetch('https://chat.example/send', { method: 'POST', body: JSON.stringify({ id, to, text }), signal })
      if (response.status === 503) throw new NotSentError('the chat service is down')
      if (!response.ok) throw new Error('the chat service answered ' + response.status)
    },
  })

  ctx.outbox.send({ key: 'welcome:ann', channel: 'chat', to: 'ann', text: 'Hello!' })
}
```

## What happens to a message

| `send` | Then |
|---|---|
| resolves | It is sent. What you return is kept as its receipt. |
| throws `NotSentError` | It certainly did not go out, so it is tried again, less and less often. With `{ permanent: true }` it fails. |
| throws anything else, takes too long, or dies with the process | It may have gone out. It is **not** sent again, unless the channel can do one of the following. |

Two things make an uncertain message harmless:

- `idempotent: true`, if the service ignores a second message with the same `id`. Use a number if it only does so for that many milliseconds.
- `check(message)`, if you can look up whether it went out. Return `true`, `false`, or `null` if you can't tell.

Without either, it stays *unknown* until you call `ctx.outbox.resolve(id, sent)`. The event `outbox/unknown` tells you about it.

## What else it does

- **One key, one message.** Queueing the same `key` again does nothing.
- **In order.** Messages to one person go out in order. One unreachable person does not hold up the others.
- **Quiet hours.** `quietHours: '22:00-08:00'` holds everything back until morning, except messages with `urgent: true`.
- **One outage, one message.** Messages with the same `incident` reach each person once, until you call `ctx.outbox.clear(incident)`.
- **Answers.** A [`dsh-work-queue`](../work-queue) job accepted with `reply: { channel, to }` sends its answer here by itself. If jobs keep failing for one reason, people hear about it once.

## Configuration

```yaml
- id: dsh-outbox
  config:
    quietHours: '22:00-08:00'
    timeZone: Asia/Shanghai
```

| Option | Default | |
|---|---|---|
| `path` | `$DSH_HOME/outbox.sqlite` | |
| `quietHours`, `timeZone` | none, the machine's own | |
| `sendTimeoutMs` | 30000 | Time limit of one attempt. |
| `retryMs` | 2000 | Pause after the first failure; it doubles up to five minutes. |
| `giveUpAfterMs` | 86400000 | A message older than this fails. |
| `failureText` | `I could not finish this request: {error}` | What people are told when their job failed. |
| `pollMs` | 1000 | |
| `keepDays` | 30 | Messages that are done are deleted after this. |
