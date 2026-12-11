# dsh-durable-work

[English](README.md) | 中文

三个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）插件，让 agent 可以放心地长期跑着：崩溃不丢活；对方没回音时，消息不会发两遍，**单子不会下两次**。

![npm run demo：重复的 webhook、kill -9、丢失的响应、聊天服务中断，四种情况下订单和消息的数量都对](.github/assets/demo.gif)

*这是 `npm run demo` 的真实输出，为了方便阅读放慢了。宿主、崩溃和故障都是真的，只有模型是写好的脚本，所以不需要 API key。*

## 要解决的问题

agent 调用 `create_order`，这时连接断了。单子到底下了没有？

dsh 会记下"这次调用发出去了"，并告诉模型结果不明。框架能做的到此为止，[官方文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/session/session-checkpoint-policy/README.zh.md)也写得很清楚：它保证的是"执行意图不丢"，不保证"只执行一次"。剩下的全看模型：也许它会去查，也许它直接再下一次。

这三个插件不让模型来赌。

## 三个插件

可以单独用，也可以一起用。一起用时，从收到事件到发出答复全程都有保障。

| | 插件 | 做什么 |
|---|---|---|
| **写入** | [`dsh-effects`](packages/effects) | 每次写入前先记一笔。结果不明时去你的系统里查，查清之前，有冲突的写入先不发。 |
| **进来** | [`dsh-work-queue`](packages/work-queue) | 事件先存盘，变成任务。每个任务只办一次，在提问人自己的会话里办，崩溃后接着办。人的消息不用等后台任务。 |
| **出去** | [`dsh-outbox`](packages/outbox) | 消息一直发到确认发出为止；拿不准有没有发出时，不重发。夜里不打扰人。 |

只想用一个的话，用 `dsh-effects`：你的工具一行都不用改。

## 先看效果

需要 Node.js 24.9 以上，不需要 API key。

```sh
git clone https://github.com/JoreyYan/dsh-durable-work
cd dsh-durable-work
npm ci --legacy-peer-deps
npm run demo
```

## 用起来

还没有发布到 npm，先从本地目录装进你的 dsh profile：

```sh
dsh plugin --profile web add ./packages/effects
```

在 `$DSH_HOME/profiles/web/cordis.patch.yml` 里写明哪些工具会写东西：

```yaml
- id: dsh-effects
  config:
    writes:
      - create_order
      - mcp__crm__update_*
```

再在你自己的插件里告诉它，怎么查一次写入有没有成功：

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

就这些。三个插件一起用的例子在 [`examples/desk`](examples/desk/desk.js)，大约 70 行。

## 它们不做什么

- **不会凭空让写入变安全。** 总得有办法知道写没写成。没有提供查法的写入，结果不明时会一直等，直到有人用 `/effects` 命令处理。
- **不负责接聊天软件。** 飞书和 QQ 可以用 dsh 官方的实验包 [`dsh-im`](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/experimental/im)，它自带收件存盘和发送回执。只做聊天的话，收发用它，写入再加 `dsh-effects`。这里的队列和投递管的是其他来源：webhook、邮件、定时任务、你自己的系统。
- **不支持多台机器分摊。** 一个数据库只跑一个宿主。

## 现状

刚写出来。在 dsh 0.2.2-rc.5 和 0.2.3-alpha.4 上测过。共 49 项测试，几乎都跑在真实的宿主上，其中几项会直接 `kill -9`。dsh 本身还是开发者预览版，会有变动，这里也会跟着变。

思路来自 [open-coo](https://github.com/JoreyYan/open-coo)：一家制造企业用 AI 管日常运营。这里是把其中这一部分重写成插件，不带任何公司特有的东西。

## 许可证

[MIT](LICENSE)
