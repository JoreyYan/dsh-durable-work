/** The agent host: DeepSeek Harness, the three plugins, and the desk. */
import { startHost } from '../../testkit/host.js'

const file = path => new URL(path, import.meta.url).href

await startHost({
  home: process.env.DESK_HOME, script: file('./model.js'),
  plugins: [
    { id: 'effects', name: '@open-coo/dsh-effects', config: { writes: ['create_order'], verifyEveryMs: 300, absentAfterMs: 500 } },
    { id: 'queue', name: '@open-coo/dsh-work-queue', config: { agent: { provider: 'replay', model: 'replay' }, pollMs: 50 } },
    { id: 'outbox', name: '@open-coo/dsh-outbox', config: { pollMs: 50, retryMs: 200 } },
    { id: 'desk', name: file('./desk.js'), config: { world: process.env.DESK_WORLD } },
  ],
})
