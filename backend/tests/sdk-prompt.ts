// What a session turn handed the SDK as its prompt, for tests that fake
// `query`. A turn passes a stream of user messages now (queue/turn-input.ts),
// not a string, and pushes the first one before calling `query` — so reading
// the stream's first message never waits. Other callers of `query` (idea
// prompts, learning) still pass a string, which is returned as it is.

type Prompt = string | AsyncIterable<{ message?: { content?: unknown } }>

export async function firstPromptText(prompt: unknown): Promise<string> {
  if (typeof prompt === 'string') return prompt
  const stream = prompt as Exclude<Prompt, string>
  const next = await stream[Symbol.asyncIterator]().next()
  if (next.done) return ''
  const content = next.value.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) => (block && typeof block === 'object' && 'text' in block ? String(block.text) : ''))
      .join('')
  }
  return ''
}

/**
 * A fake `query` result that first records the prompt (through `record`), then
 * yields whatever `inner` yields — the shape every worker test's fake needs.
 */
export function recordingTurn<T>(
  prompt: unknown,
  record: (text: string) => void,
  inner: AsyncIterable<T>,
): AsyncIterable<T> {
  return (async function* () {
    record(await firstPromptText(prompt))
    yield* inner
  })()
}
