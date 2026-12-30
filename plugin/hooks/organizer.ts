import type { EngineInterface, Register } from 'claude-code'

/**
 * Background organizer: after an answer, hands the new part of the
 * conversation to a small model, and its answer to the ThreadMind server. The
 * server decides when it is worth it, what is sent and what is kept. This
 * module only carries messages: the model is called with the session's own
 * sign-in, outside of the conversation.
 */

const SERVER = 'plugin:thread-mind:thread-mind'
/** Parts of a conversation taken in a row, when it is far behind. */
const MAX_PASSES = 4

type Input = Record<string, string | number>

export const register: Register = (on, options) => {
  if (options.auto_organize !== true) return
  const model = options.organizer_model === 'sonnet' ? 'sonnet' : 'haiku'

  on('session.start', async ($, e, next) => {
    // What the last conversations left when they ended
    later($, model, { source: 'startup' })
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && !e.isAborted) later($, model, {})
    return result
  })

  on('session.end', async ($, e, next) => {
    // After /clear the process goes on, and the transcript stays
    if (e.reason === 'clear') {
      later($, model, { source: 'clear', session_id: e.sessionId })
    }
    return next(e)
  })
}

/** Off the turn: nobody waits for it, and a failure stays out of the way. */
function later($: EngineInterface, model: string, input: Input): void {
  $.clock.after(0, () => organize($, model, input).catch(() => {}))
}

async function organize($: EngineInterface, model: string, input: Input): Promise<void> {
  for (let i = 0; i < MAX_PASSES; i++) {
    const request = await ask($, { event: 'organize-prepare', ...input })
    if (!request?.pass) return

    const { pass, system, prompt, schema } = request
    const answer = await $.model.complete({
      model,
      system: [{ text: system, cache: true }],
      prompt,
      schema,
      // Filing takes little thought, but what it takes counts in the limit
      effort: 'low',
      maxTokens: 10_000,
    })
    if (!answer.isAnswered) {
      await ask($, { event: 'organize-failed', pass, reason: answer.reason })
      return
    }

    const { usage } = answer
    const result = await ask($, {
      event: 'organize-apply',
      pass,
      reply: answer.text,
      input_tokens:
        usage.input_tokens +
        (usage.cache_read_input_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0),
      output_tokens: usage.output_tokens,
    })
    if (result?.report) $.ui.toast(`ThreadMind: ${result.report}`)
    // Several conversations may be waiting at startup
    if (!result?.more && input.source !== 'startup') return
  }
}

/** Call the server's hook endpoint, and read its JSON answer if there is one. */
async function ask($: EngineInterface, input: Input) {
  const { content, isError } = await $.mcp.call(SERVER, 'threadmind_hook', input)
  const block = content[0]
  if (isError || block?.type !== 'text' || !block.text) return null
  return JSON.parse(block.text)
}
