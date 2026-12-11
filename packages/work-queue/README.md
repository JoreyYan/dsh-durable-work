# dsh-work-queue

A durable inbox for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) agents. Part of [dsh-durable-work](../../README.md).

```sh
dsh plugin --profile web add @open-coo/dsh-work-queue
```

```js
export const inject = ['workQueue']

export function apply(ctx) {
  webhook.on('message', async (message, acknowledge) => {
    ctx.workQueue.accept({
      user: message.from,        // whose conversation it is
      source: 'webhook',
      eventId: message.id,       // the same event again is recognized
      prompt: message.text,
    })
    acknowledge()                // it is on disk now
  })

  ctx.workQueue.onSettled(job => {
    console.log(job.user, job.state === 'done' ? job.result : job.error)
  })
}
```

## What you can rely on

- **Once on disk, it gets done.** `accept()` returns after the job is stored. A crash, a restart or an error puts it back in line.
- **The same event is one job.** Webhooks may be delivered as often as they like. The same id with different content is an error.
- **An answer is not worked out twice.** If the process dies after the model answered, the answer is taken from the session log.
- **A retry goes on where it stopped.** The agent keeps what it already found out. With [`dsh-effects`](../effects), it does not repeat its writes either.
- **People come first.** Lanes run side by side, each with its own slots. Within one conversation, jobs run in order.
- **You hear about every job.** `onSettled` handlers are called again if they throw, or if the process died before they were done. So they must not mind being called twice.

With [`dsh-outbox`](../outbox), the answer can go straight back: add `reply: { channel: 'chat', to: message.from }`.

## Interface

| `ctx.workQueue` | |
|---|---|
| `accept({ user, source, eventId, prompt, lane?, runAt?, session?, context?, reply? })` | Take in an event. Returns `{ job, duplicate }`. `runAt` sets it for later; `session` names a conversation that isn't simply the user's own; `context` comes back on the job. |
| `onSettled(handler)` | Hear about done and failed jobs. |
| `job(id)`, `list({ state?, user?, limit? })`, `stats()` | Look at jobs, and at how long they wait in each lane. |
| `cancel(id)` | Stop a job, also while it runs. |
| `gate(open)` | Pause the work while `open()` returns false. Events are still taken in. |
| `compose(job => ({ agentOptions?, setup?, meta? }))` | Choose the model or the tools for a job's agent. |

## Configuration

```yaml
- id: dsh-work-queue
  config:
    lanes: { chat: 2, background: 1 }    # slots; the first lane is the default
    agent: { provider: deepseek-official, model: deepseek-flash }
```

| Option | Default | |
|---|---|---|
| `path` | `$DSH_HOME/work-queue.sqlite` | |
| `lanes` | `{ chat: 2, background: 1 }` | How many jobs each lane runs at once. |
| `agent` | the model chosen in DSH | `provider`, `model`, `reasoningEffort`, `maxTokens`, `cwd`. |
| `maxAttempts` | 3 | Then the job fails. |
| `retryMs` | 15000 | Pause before the next attempt. |
| `turnTimeoutMs` | 600000 | Time limit of one attempt. |
| `leaseMs` | 60000 | A job that shows no sign of life for this long runs again. |
| `pollMs` | 1000 | How often due jobs are looked for. |
| `idleMs` | 600000 | Idle conversations are unloaded after this. |
| `keepDays` | 30 | Finished jobs are deleted after this. |

## Limits

- Whatever you accept, the agent acts on. Check who sent it before you call `accept()`.
- Run one host per database.
- A job counts as done when the agent has answered. Whether the answer is any good is another question.
