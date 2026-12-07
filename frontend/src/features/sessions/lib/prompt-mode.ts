import type { TurnMode } from '../hooks/use-sessions'

/**
 * What a `prompt` message's stored payload says about its mode: sent by hand
 * as Code (no key) or Talk (`mode: 'qa'`), sent as Auto and not decided yet
 * (`mode: 'auto'`), or decided by Auto (`mode` resolved to `'code'`/`'qa'`
 * beside a `modeDecision`).
 *
 * Its own module because two things read it and neither may import the other:
 * the transcript tree (transcript.ts) and the message cache's "is this the
 * same message" check (message-cache.ts), which has to notice a prompt turning
 * from pending Auto into decided.
 */

/** The router's own answer, or `'failed'` when its call did not produce one
 * and the turn ran as Talk. */
export type ModeVerdict = 'make_changes' | 'read_only' | 'unclear' | 'failed'

export interface ModeDecision {
  verdict: ModeVerdict
  reason: string
}

export interface PromptMode {
  /** `'auto'` only while the prompt is waiting for its turn to start; a
   * decided one carries the mode it ran in. */
  mode: TurnMode
  /** Present only when Auto decided this prompt. */
  decision: ModeDecision | null
}

const VERDICTS: readonly unknown[] = ['make_changes', 'read_only', 'unclear', 'failed']

function decisionOf(value: unknown): ModeDecision | null {
  if (typeof value !== 'object' || value === null) return null
  const { verdict, reason } = value as { verdict?: unknown; reason?: unknown }
  if (!VERDICTS.includes(verdict)) return null
  return {
    verdict: verdict as ModeVerdict,
    reason: typeof reason === 'string' ? reason.trim() : '',
  }
}

/**
 * Reads the mode off a prompt payload. `payload` is `unknown` on the wire, so
 * this reads it key by key rather than trusting its shape: anything it does not
 * recognise is Code with no decision, which renders exactly as every prompt did
 * before modes existed.
 *
 * Only `mode` and `modeDecision` count. The payload's `auto: true` is the
 * agent continuing itself — an older, unrelated feature — and says nothing
 * about this.
 */
export function promptModeOf(payload: unknown): PromptMode {
  const p =
    typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
  // A decision beside a still-'auto' mode is not something the backend writes
  // (it records both in one update); read as undecided rather than guessing
  // which mode it meant.
  if (p.mode === 'auto') return { mode: 'auto', decision: null }
  return { mode: p.mode === 'qa' ? 'qa' : 'code', decision: decisionOf(p.modeDecision) }
}
