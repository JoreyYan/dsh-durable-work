/** A model that needs no key and no network: a script decides every reply.
 *
 * The script module's default export receives the conversation so far and returns `{text}` or `{tool, args}`.
 * Everything else (the loop, tools, session log, crash recovery) is the real harness. */
import { LlmAdapter } from '@deepseek-ai/dsh-llm'

export const name = 'replay-model'
export const inject = ['llm']

let calls = 0

/** Flatten the request into `{role, text, tool, args, callId, isError}` rows a script can read. */
function transcript(messages) {
  const rows = []
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'text') rows.push({ role: message.role, text: block.text, isError: message.isError })
      if (block.type === 'tool-call') rows.push({ role: 'call', tool: block.name, args: JSON.parse(block.arguments || '{}'), callId: block.id })
    }
  }
  return rows
}

class ReplayAdapter extends LlmAdapter {
  constructor(script) { super(); this.script = script }

  providerInfo(provider) { return { id: provider, name: 'Replay' } }
  async listModels(provider) { return [{ provider, id: 'replay', name: 'Replay' }] }
  async resolveModel(provider, model) { return { provider, id: model, name: model } }

  async * stream(options) {
    const reply = await this.script(transcript(options.messages), options)
    options.signal?.throwIfAborted()
    if (reply.tool) {
      const id = `call-${process.pid}-${++calls}`
      const args = JSON.stringify(reply.args ?? {})
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: reply.tool, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: reply.tool, arguments: args } }
    } else {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply.text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply.text } }
    }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
    yield { type: 'finish', reason: { kind: reply.tool ? 'tool-calls' : 'stop' } }
  }
}

export async function apply(ctx, { script }) {
  const { default: decide } = await import(script)
  ctx.llm.registerAdapter(['replay'], new ReplayAdapter(decide))
}
