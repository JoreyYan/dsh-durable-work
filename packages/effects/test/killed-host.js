/** Starts a write that never returns, so the test can kill the process in the middle of it. */
import { join } from 'node:path'
import { testHost, tool, ask, callInOrder, packageUrl } from '../../../testkit/test-host.js'

const home = process.argv[2]
const { ctx } = await testHost({ after() {} }, {
  home, script: callInOrder(['create_order', { no: 'A' }]),
  plugins: [{ id: 'effects', name: packageUrl('effects'), config: { writes: ['create_order'], path: join(home, 'effects.sqlite') } }],
  setup(ctx) { ctx.tools.register(tool('create_order', () => { process.send('writing'); return new Promise(() => {}) })) },
})
await ask(ctx, 'go')
