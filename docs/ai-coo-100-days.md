# Our COO is an AI. Now it upgrades itself.

![Our COO is an AI. Now it upgrades itself.](../.github/assets/self-upgrade-cover.png)

At 5:10 pm Beijing time on December 11, our COO opened a pull request to fix itself.

About ten tasks had been refusing to close. Before it can close a task that came in by email, it has to check its saved copy against the original message, and the check kept failing. The words were the same. The line breaks weren't. So it changed the check:

```diff
-        if (source.get('quote') != body['text'] or source.get('attachments') != body['attachments']
+        stored_quote = (source.get('quote') or '').replace('\r\n', '\n').replace('\r', '\n').rstrip()
+        reparsed_text = (body['text'] or '').replace('\r\n', '\n').replace('\r', '\n').rstrip()
+        if (stored_quote != reparsed_text or source.get('attachments') != body['attachments']
```

It posted the change in a group chat and waited five minutes. Nobody objected. At 5:15 it merged the pull request and redeployed itself.

No person wrote that code, reviewed it or pressed a button. Our COO is an AI.

## Who we are

We're [SmartonEPower](https://www.soaipower.com), a company in China that makes magnetic components for power electronics. We have customers, suppliers and contract factories, and every day we worry about delivery dates, missing parts and quality.

The AI started on September 3. December 12 is its hundredth day.

## How it upgrades itself

An upgrade starts when a colleague points out a mistake, or when the AI looks back at a conversation that went badly. Then:

1. It edits a copy of the code in a sandbox.
2. The change has to pass a set of hard-coded gates.
3. It opens a pull request and announces it in a group chat.
4. It waits five minutes. Anyone can reply "pause" and it stops.
5. It merges and deploys.
6. If the new version doesn't come up, it rolls itself back.

From December 5 to 11 it shipped 20 changes this way: 12 to itself, 7 to our ERP and 1 to both. Four were rolled back.

They're small. Thirteen of the twenty added five lines of code or fewer. Two of my favorites:

**It took away its own shortcut.** On a timer, it would recheck open tasks and close the ones that passed. One kind of check turned out to be impossible to fail, so it was closing tasks that weren't done. Its fix was to change `close=True` to `close=False`. It can't close tasks that way anymore.

**It rewrote its own manual.** A colleague asked about a batch that was missing test data. The AI called a function with the wrong arguments, crashed, and never answered. Afterwards it worked out that its instructions for that function were unclear. The function itself is off limits to it, so it fixed the instructions.

## The fence

Nobody reviews these changes before they go live, so what it can't do matters more than what it can:

- It can't touch sign-in, roles or identity, secrets, deploy settings, or its own upgrade and release code.
- `DROP`, `TRUNCATE` and unscoped `DELETE` are rejected.
- All of this is [enforced in code](https://github.com/JoreyYan/open-coo/blob/main/dsh/erp_evolver.py). None of it depends on the AI behaving well.

It has weak spots, and I'd rather name them. Five minutes is long enough to object but too short for a real review. And the health check only asks whether the new version is running. It won't notice a change that runs fine and is wrong. What we rely on there is that the changes are small, they're announced, and undoing one takes minutes.

Our own pipeline is another. At least two of the four rollbacks were false alarms: the AI resubmitted the same fix later and it passed. The new version was up, but the check didn't see it. We can live with that. Rolling back a good change costs us eight minutes.

## Why we let it decide

In the beginning it could only suggest things, and someone had to reply "adopt". In three months it made 132 suggestions. 109 of them got no answer.

A suggestion that waits for a nod might as well not exist. So we let it make the call:

- Every hour it goes through everything open in the company, hands out the next step, and chases what's late. It has done this 711 times.
- At 8:30 every morning, each person with something due gets a private message about their own work.
- If it has chased something three times and nothing moved, it doesn't chase a fourth time. It asks around, books a meeting, or puts it in the boss's briefing.

Anything involving money or approvals still needs a person to say so.

People ask how we made it proactive. It has a list of everything that's open, and an alarm that rings every hour. That's all.

## Why a company and not a person

Everyone seems to be building AI that runs a person's life. We think running a company is easier.

A person's life is scattered across chats, dozens of apps and their own head. Every piece needs its own permission, and often only that person knows whether something is done.

Nearly everything a company knows is in three places: chat (how people work together), the ERP (what's true), and email (what customers and suppliers say). By our estimate that's more than 90% of it. It already belongs to the company, it's already digital, and you can check whether something got done: the goods shipped or they didn't.

The rest is what people see on the shop floor, say on the phone, or haven't said yet. That part is for people.

## The hardest part is not knowing

You can only leave an AI alone if it's safe when things go wrong.

Say it places an order and the connection drops. Did the order go through? A person would check. An AI will often just try again, and now you have two orders.

Our rule: **if you don't know, stop and find out. Never guess.**

In the past two months it has tried to do something on the company's behalf more than two thousand times: logging tasks, messaging people, sending email, changing the ERP. The system knows how each of those ended, except for one. It's holding that one until it finds out.

We rewrote those rules as three open-source plugins for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), called [dsh-durable-work](https://github.com/JoreyYan/dsh-durable-work). One keeps a write from happening twice, one keeps work from getting lost in a crash, and one keeps a message from going out twice. They're new, and our own production hasn't moved to them yet.

![A duplicate webhook, a killed process, a lost reply and a chat outage. Each ends with the right number of orders and messages.](../.github/assets/demo.gif)

## What 100 days taught us

**A broken AI doesn't say it's broken.** One day in October, every ERP query it made failed. The cause was Chinese names in an HTTP header, which only takes Latin-1. All day it told people "this endpoint doesn't seem to work very well". Now a failure has to look like a failure.

**Numbers come from the ERP.** We once asked it for statistics on a batch of test data. It read the data in pieces and did the sums in its head. Now it explains numbers and never computes them.

**It replaces coordination.** It doesn't do anyone's job. It took over the chasing, the reminding and the passing on of messages. So the first thing that changed was who people report to.

**Know how to go back before you let go.** We let it change itself because we can undo it in eight minutes.

**You can swap the model. You can't swap the rules.** We've run it on models from three vendors, and a smarter model was almost never what made it better. What did was seeing more of the company, having its own clock, and rules that came out of one accident after another.

It still makes mistakes, and it can't see the shop floor. But 100 days ago, it was a bot that posted one message in a group chat every morning.

---

The AI COO and the ERP are open source: [open-coo](https://github.com/JoreyYan/open-coo). You can [watch it run a made-up company](https://open-coo-demo.vercel.app/feishu?lang=en) in your browser, no sign-up.

*This article was created with the help of AI, from our own production records.*
