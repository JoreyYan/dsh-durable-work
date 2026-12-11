# dsh-effects

Write receipts for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) tools. When a write's outcome is unknown, this plugin finds out what happened before anything is written again. Part of [dsh-durable-work](../../README.md).

```sh
dsh plugin --profile web add @open-coo/dsh-effects
```

## What happens to a write

Before a listed tool runs, a receipt goes to disk. Then:

| The call | What the plugin does | What the model gets |
|---|---|---|
| succeeds | marks the receipt *landed* | the result |
| never ran (invalid arguments, cancelled before it started) | marks it *absent* | the error |
| fails, times out, or dies with the process | marks it *unknown* and runs your check | see below |

| Your check says | Then |
|---|---|
| it landed | The model gets the value you found, as if nothing had happened. |
| it did not land | The model is told it is safe to try again. |
| it can't tell, or there is no check | Writes in the same group are held back, and the model is told not to repeat it or report it as done. Reading goes on. The check runs again in the background. |

Suppose the background check then finds that the write did land, and the model makes the same call again, perhaps because the process died and it never heard back. The call is not sent. The model gets the result of the first one, and a note saying so. If it really wants another one, it can call again.

## Configuration

A patch in your profile replaces the whole `config`:

```yaml
- id: dsh-effects
  config:
    writes:
      - create_order             # a tool name
      - mcp__crm__*              # * matches anything
      - tool: update_stock
        key: [item]              # an unknown write to one item does not hold up the others
      - tool: pay_invoice
        group: money             # tools in one group wait for each other
      - tool: refund
        group: money
```

| Option of a write | Default | |
|---|---|---|
| `group` | the tool's name | Writes in one group wait for each other. |
| `key` | | Arguments that say which record is written. Other records don't wait. |
| `errorMeans` | `unknown` | `not-written` if an error from this tool proves that nothing was written. |
| `notWritten` | | Error codes that prove it. Your tool can also throw a `HarnessError` with the code `EFFECT_NOT_STARTED`. |

| Option | Default | |
|---|---|---|
| `path` | `$DSH_HOME/effects.sqlite` | |
| `verifyTimeoutMs` | 15000 | Time limit of one check. |
| `verifyEveryMs` | 5000 | How often unknown writes are looked at. Checks that prove nothing back off to five minutes. |
| `absentAfterMs` | 3000 | "It did not land" only counts this long after the call ended, because it may still be on its way. Set it above the longest time your system takes. |
| `keepDays` | 90 | Settled receipts are deleted after this. |

## Checks

```js
export const inject = ['effectReceipts']

export function apply(ctx) {
  ctx.effectReceipts.verify('create_order', async ({ id, args, signal }) => {
    const response = await fetch(`https://erp.example/orders?ref=${id}`, { signal })
    if (!response.ok) return null                       // can't tell: ask again later
    const [order] = await response.json()
    return order ? { landed: true, value: order }       // what the tool would have returned
      : { landed: false }
  })
}
```

A check must only read. The best thing to look for is the receipt's own id. Your tool can send it along:

```js
async execute(args, exec) {
  return createOrder({ ...args, ref: ctx.effectReceipts.idOf(exec) })
}
```

If your API takes an idempotency key, this is the value to use.

## By hand

`/effects` lists the writes with an unknown outcome. `/effects landed <id>` and `/effects absent <id>` settle one.

The event `effect-receipts/settled` tells you when an unknown write is settled, for example to let people know.

## Limits

- A check that says "it did not land" too early can still lead to a second write. That is what `absentAfterMs` is for.
- Only the conversation that made a call gets its result handed over. In another conversation, the same call is a new write.
