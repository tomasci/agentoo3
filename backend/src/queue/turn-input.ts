// The user side of one turn's conversation with the Agent SDK, as a stream.
//
// A turn used to hand `query()` a single prompt string, and the SDK closed its
// input the moment it had written it: nothing sent afterwards could reach the
// running turn, so a message typed mid-turn waited in the queue for the turn to
// end. Streaming input keeps the input open, so a message the operator sends
// while the agent works is pushed into this stream and the SDK hands it to the
// agent as soon as the tool calls it is running finish (priority 'next').
//
// The stream has to be closed, too: the SDK keeps the process alive for as
// long as input may still arrive, so a turn whose input is never closed never
// ends. The worker closes it once a result has accounted for everything pushed
// (see session-run.worker.ts).

import { randomUUID } from 'node:crypto'
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'

export class TurnInput {
  private readonly queue: SDKUserMessage[] = []
  private wake: (() => void) | null = null
  private ended = false

  /** Whether `close` has been called: nothing pushed after it would be read. */
  get closed(): boolean {
    return this.ended
  }

  push(message: SDKUserMessage): void {
    if (this.ended) throw new Error('Turn input is closed')
    this.queue.push(message)
    this.wake?.()
  }

  /** Idempotent. Anything already pushed is still delivered. */
  close(): void {
    this.ended = true
    this.wake?.()
  }

  async *stream(): AsyncGenerator<SDKUserMessage, void> {
    while (true) {
      const next = this.queue.shift()
      if (next) {
        yield next
        continue
      }
      if (this.ended) return
      await new Promise<void>((resolve) => {
        this.wake = resolve
      })
      this.wake = null
    }
  }
}

/**
 * A user message for the SDK, with a fresh uuid the SDK echoes back in
 * `user_message_uuids` on the frames and the result of the turn that read it —
 * which is how the worker learns that a message pushed mid-turn was read.
 *
 * A fresh uuid rather than the prompt row's own id: the SDK keeps uuids in its
 * transcript, and the same row is never sent twice today, but a reused uuid
 * is the kind of coincidence a later change could make true.
 *
 * `human` marks text the operator typed. An auto-continuation (agentoo's own
 * words to the agent) is sent without an origin, exactly as the plain prompt
 * string it used to be.
 */
export function userMessage(
  text: string,
  { human, priority }: { human: boolean; priority?: 'next' },
): SDKUserMessage {
  return {
    type: 'user',
    message: { role: 'user', content: text },
    parent_tool_use_id: null,
    uuid: randomUUID(),
    ...(priority && { priority }),
    ...(human && { origin: { kind: 'human' as const } }),
  }
}

/**
 * The uuids of the user messages an SDK frame says its turn has consumed.
 * `user_message_uuids` is the full list; `user_message_uuid` alone is what an
 * older CLI sends, and is always a member of the list when both are present.
 */
export function consumedUuids(message: unknown): string[] {
  if (!message || typeof message !== 'object') return []
  const { user_message_uuids: many, user_message_uuid: one } = message as {
    user_message_uuids?: unknown
    user_message_uuid?: unknown
  }
  const out = Array.isArray(many) ? many.filter((u): u is string => typeof u === 'string') : []
  if (typeof one === 'string' && !out.includes(one)) out.push(one)
  return out
}
