# dsh-durable-work

English | [中文](README.zh-CN.md)

Three plugins that make [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) agents safe to leave running. After a crash, nothing is lost. When a reply goes missing, no message goes out twice and **no order is placed twice**.

![npm run demo: a duplicate webhook, a kill -9, a lost reply and a chat outage, each ending with the right number of orders and messages](.github/assets/demo.gif)

*Real output of `npm run demo`, paced for reading. The host, the crashes and the faults are real. Only the model is scripted, so it needs no API key.*

## Where this comes from

[SmartonEPower](https://www.soaipower.com) makes magnetic components for power electronics. Since September 2026, its COO has been an AI. Every hour it goes through everything in flight, decides for itself what to push, hands out work and chases it. It also **upgrades itself**: in one week it wrote and shipped 20 changes on its own, 12 of them to its own code. Four failed their health check and were rolled back automatically. [Here is how that works.](https://github.com/JoreyYan/open-coo#it-upgrades-itself)

You can only leave an agent that much alone if it never guesses whether something it did went through. These plugins are that part, rewritten for any DSH agent.

## The problem

Your agent calls `create_order`. The connection drops. Was the order placed?

DSH records that the call went out, and tells the model that the outcome is unknown. That is as far as a harness can go. Its [own docs](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/session/session-checkpoint-policy/README.md) call it "durable execution intent, not exactly-once effects". The rest is up to the model: maybe it checks, maybe it just tries again.

These plugins take that decision away from the model.

## The plugins

Each one works on its own. Together they cover the whole way from an event to an answer.

| | Plugin | What it does |
|---|---|---|
| **Writes** | [`dsh-effects`](packages/effects) | Records every write before it is sent. If the outcome is unknown, it looks the write up in your system, and holds back conflicting writes until it knows. |
| **In** | [`dsh-work-queue`](packages/work-queue) | Turns events into jobs on disk. Each is worked on once, in the conversation of whoever asked, and picked up again after a crash. People don't wait for background jobs. |
| **Out** | [`dsh-outbox`](packages/outbox) | Sends messages until they are known to have gone out, and never again when that is uncertain. Keeps quiet at night. |

If you only take one, take `dsh-effects`: it needs no changes to your tools.

## Try it

You need Node.js 24.9 or later. No API key.

```sh
git clone https://github.com/JoreyYan/dsh-durable-work
cd dsh-durable-work
npm ci --legacy-peer-deps
npm run demo
```

## Use it

Install a plugin into your DSH profile:

```sh
dsh plugin --profile web add @open-coo/dsh-effects
```

Then say which of your tools write something, in `$DSH_HOME/profiles/web/cordis.patch.yml`:

```yaml
- id: dsh-effects
  config:
    writes:
      - create_order
      - mcp__crm__update_*
```

And, in a plugin of your own, how to find out whether a write landed:

```js
export const name = 'my-checks'
export const inject = ['effectReceipts']

export function apply(ctx) {
  ctx.effectReceipts.verify('create_order', async ({ args }) => {
    const order = await findOrder(args.order_no)
    return order ? { landed: true, value: order } : { landed: false }
  })
}
```

That is all. [`examples/desk`](examples/desk/desk.js) shows all three plugins together, in about 70 lines.

## What they don't do

- **They don't make an unsafe write safe by magic.** Somebody has to know whether the write landed. Without a check, an unknown write waits until a person settles it with `/effects`.
- **They don't connect chat apps.** For Feishu/Lark and QQ, DSH has its own experimental [`dsh-im`](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/experimental/im), with a durable inbox and send receipts. If chat is all you need, use that for coming and going, and add `dsh-effects` for the writes. The queue and the outbox are for everything else that reaches an agent: webhooks, mail, timers, your own systems.
- **They don't spread over several machines.** Run one host per database.

## Status

New. Tested with DSH 0.2.2-rc.5 and 0.2.3-alpha.4. Nearly all of the 51 tests run on a real host, and some of them kill it with `kill -9`. DSH itself is a developer preview and still changes; so may this.

It is a fresh rewrite of what runs in [open-coo](https://github.com/JoreyYan/open-coo). Our own production has not moved to it yet.

## License

[MIT](LICENSE)
