/** Takes a job and gets stuck in the middle of its write, so the test can kill the process there. */
import { testHost, tool, packageUrl } from '../../../testkit/test-host.js'

const home = process.argv[2]
const { ctx } = await testHost({ after() {} }, {
  home, script: () => ({ tool: 'create_order', args: { no: 'A' } }),
  plugins: [
    { id: 'queue', name: packageUrl('work-queue'), config: { agent: { provider: 'replay', model: 'replay' }, pollMs: 25 } },
    { id: 'effects', name: packageUrl('effects'), config: { writes: ['create_order'] } },
  ],
  setup(ctx) { ctx.tools.register(tool('create_order', () => { process.send('writing'); return new Promise(() => {}) }, { type: 'object', properties: { no: { type: 'string' } } })) },
})
ctx.workQueue.accept({ user: 'ann', source: 'web', eventId: 'e1', prompt: 'order A' })
