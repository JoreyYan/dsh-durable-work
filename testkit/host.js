/** Boot a real DeepSeek Harness host with the replay model and the given plugins. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { boot } from '@deepseek-ai/dsh-app-boot'

const file = path => new URL(path, import.meta.url).href

/** @param {{home: string, script: string, plugins: Array<{id: string, name: string, config?: object}>}} options */
export async function startHost({ home, script, plugins }) {
  mkdirSync(home, { recursive: true })
  process.env.DSH_HOME = home
  const rows = [
    ['llm', '@deepseek-ai/dsh-llm'],
    ['session', '@deepseek-ai/dsh-session'],
    ['session-projection', '@deepseek-ai/dsh-session-projection'],
    ['system-prompt', '@deepseek-ai/dsh-system-prompt', { includeHarnessIdentity: false, includeRuntimeContext: false }],
    ['tools', '@deepseek-ai/dsh-tools'],
    ['tool-executor', '@deepseek-ai/dsh-tool-executor-native'],
    ['agents', '@deepseek-ai/dsh-agent'],
    ['loop', '@deepseek-ai/dsh-agent-loop'],
    ['persistence', '@deepseek-ai/dsh-session-persistence-jsonl', { root: join(home, 'sessions'), compression: 'none', packChunks: false }],
    ['checkpoints', '@deepseek-ai/dsh-session-checkpoint-policy'],
    ['model', file('./replay-model.js'), { script }],
  ].map(([id, name, config]) => ({ id, name, ...(config && { config }) }))
  const path = join(home, 'host.cordis.yml')
  writeFileSync(path, JSON.stringify([...rows, ...plugins], null, 2))
  return boot('durable-work', path, undefined, undefined, new URL('../', import.meta.url).href)
}
