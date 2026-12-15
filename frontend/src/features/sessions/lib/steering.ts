import type { SessionTurn } from '@/shared/api/generated/types/SessionTurn'
import type { SessionMessage, TurnMode } from '../hooks/use-sessions'
import { promptModeOf } from './prompt-mode'

/**
 * What sending now would do while the session is busy: a message goes into the
 * running turn when it asks for the same mode, and waits for that turn to end
 * when it does not. The composer says which before the reader sends, so this
 * answers it from what the page already holds rather than from the backend.
 */

/** The mode of the turn running right now, or `null` when it cannot be told:
 * nothing is running (the session is only `queued`, a turn about to start), the
 * running turn's prompt is not in the loaded window, or it was sent as Auto and
 * has not been decided yet.
 *
 * Only one turn runs at a time, so it is the newest one that started and has
 * not ended — the same reading `buildFeed` (turns.ts) uses to call a block
 * running. A decided Auto prompt carries the mode it resolved to in its own
 * payload (prompt-mode.ts), so it is read like any other. */
export function runningTurnMode(
  messages: readonly SessionMessage[],
  turns: readonly SessionTurn[],
  sessionStatus: string | null | undefined,
): TurnMode | null {
  if (sessionStatus !== 'running') return null
  let running: SessionTurn | null = null
  let runningAt = Number.NEGATIVE_INFINITY
  for (const turn of turns) {
    if (!turn.startedAt || turn.endedAt) continue
    const at = Date.parse(turn.startedAt)
    if (Number.isNaN(at) || at < runningAt) continue
    running = turn
    runningAt = at
  }
  if (!running) return null
  const prompt = messages.find((m) => m.type === 'prompt' && m.id === running.id)
  if (!prompt) return null
  const { mode } = promptModeOf(prompt.payload)
  return mode === 'auto' ? null : mode
}

/** Which sentence the composer shows under a busy session. */
export type BusyNote = 'into' | 'after' | 'intoIfAuto' | 'intoIfSame'

/**
 * `selected` is the switch next to the text box. Auto is decided only when the
 * message's turn starts, so it can promise nothing but "if it picks the same
 * mode"; and with no known running mode (see `runningTurnMode`) a fixed choice
 * can promise no more than that either.
 */
export function busyNote(selected: TurnMode, running: TurnMode | null): BusyNote {
  if (selected === 'auto') return 'intoIfAuto'
  if (running === null) return 'intoIfSame'
  return selected === running ? 'into' : 'after'
}
