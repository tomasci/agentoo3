// What an inline button carries back to the bot.
//
// Telegram caps `callback_data` at 64 bytes and hands it back verbatim from any
// client, so it holds ids and short tokens, never names, and is parsed like any
// other untrusted input: a string that is not exactly one of these shapes is
// not a callback of ours.
//
// Formats (the part before the first `:` picks the kind):
//   m:<topicId>:<c|q>        set a topic's mode to Code / Q&A
//   st:<topicId>             stop the turn running in a topic (the status message's button)
//   ck:<sessionId>           open the session a compaction produced, here (the note in the old topic)
//   np:<flow>:<n>            /new: project number n of the snapshot
//   nq:<flow>:<n>            /new: project page n
//   na:<flow>:<n>            /new: agent number n of the snapshot
//   sp:<flow>:<n>            /sessions: project number n
//   sq:<flow>:<n>            /sessions: project page n
//   so:<flow>:<n>            /sessions: session number n
//   x:<flow>                 cancel the flow
// `<flow>` is the short token of an in-memory menu (see lobby.ts); `<n>` is an
// index into the list that menu showed, so a stale button can only ever point
// at something that menu really offered. `ck:` is the one that names a session
// directly (a menu would not outlive the note it sits under, which is read days
// later): the handler therefore proves the id is a compaction's result whose
// source this chat has a topic for, instead of trusting it (compaction-links.ts).

import type { TurnMode } from '@/features/sessions/schema'

export const MAX_CALLBACK_BYTES = 64

export type Callback =
  | { kind: 'mode'; topicId: string; mode: TurnMode }
  | { kind: 'stop'; topicId: string }
  | { kind: 'compacted'; sessionId: string }
  | { kind: 'newProject'; flow: string; index: number }
  | { kind: 'newPage'; flow: string; page: number }
  | { kind: 'newAgent'; flow: string; index: number }
  | { kind: 'sessionsProject'; flow: string; index: number }
  | { kind: 'sessionsPage'; flow: string; page: number }
  | { kind: 'sessionsOpen'; flow: string; index: number }
  | { kind: 'cancel'; flow: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const FLOW = /^[0-9a-z]{4,16}$/
const NUMBER = /^\d{1,4}$/

/** `m:` data for a topic, validated so a malformed id is never sent to the
 * database (a non-UUID against a uuid column is an error, not a miss). */
export const isTopicId = (value: string): boolean => UUID.test(value)

/** A fresh flow token: eight lowercase base-36 characters. Not a secret (only
 * allowlisted users ever see a menu, and the chat is checked too); it just has
 * to tell this chat's open menus apart. `random` yields numbers in [0, 1). */
export function newFlowToken(random: () => number = Math.random): string {
  let token = ''
  while (token.length < 8) token += Math.floor(random() * 36).toString(36)
  return token
}

export function encodeCallback(callback: Callback): string {
  let data: string
  switch (callback.kind) {
    case 'mode':
      data = `m:${callback.topicId}:${callback.mode === 'qa' ? 'q' : 'c'}`
      break
    case 'stop':
      data = `st:${callback.topicId}`
      break
    case 'compacted':
      data = `ck:${callback.sessionId}`
      break
    case 'newProject':
      data = `np:${callback.flow}:${callback.index}`
      break
    case 'newPage':
      data = `nq:${callback.flow}:${callback.page}`
      break
    case 'newAgent':
      data = `na:${callback.flow}:${callback.index}`
      break
    case 'sessionsProject':
      data = `sp:${callback.flow}:${callback.index}`
      break
    case 'sessionsPage':
      data = `sq:${callback.flow}:${callback.page}`
      break
    case 'sessionsOpen':
      data = `so:${callback.flow}:${callback.index}`
      break
    case 'cancel':
      data = `x:${callback.flow}`
      break
  }
  // A programming error, not input: every part above is bounded.
  if (new TextEncoder().encode(data).length > MAX_CALLBACK_BYTES) {
    throw new Error(`callback_data over ${MAX_CALLBACK_BYTES} bytes: ${data}`)
  }
  return data
}

/** `data` as a callback of ours, or null for anything else. */
export function decodeCallback(data: string | undefined): Callback | null {
  if (!data || data.length > MAX_CALLBACK_BYTES) return null
  const [kind, first, second, ...rest] = data.split(':')
  if (rest.length > 0 || first === undefined) return null

  if (kind === 'm') {
    if (!UUID.test(first) || (second !== 'c' && second !== 'q')) return null
    return { kind: 'mode', topicId: first.toLowerCase(), mode: second === 'q' ? 'qa' : 'code' }
  }

  if (kind === 'st') {
    // The topic id is all it carries: which session to stop is read from the
    // binding, and whose chat it is is checked against the chat it came from.
    if (!UUID.test(first) || second !== undefined) return null
    return { kind: 'stop', topicId: first.toLowerCase() }
  }

  if (kind === 'ck') {
    // A session id and nothing else. Whose it is, and whether it is one a
    // compaction made, is checked against the database by the handler.
    if (!UUID.test(first) || second !== undefined) return null
    return { kind: 'compacted', sessionId: first.toLowerCase() }
  }

  if (!FLOW.test(first)) return null
  if (kind === 'x') return second === undefined ? { kind: 'cancel', flow: first } : null
  if (second === undefined || !NUMBER.test(second)) return null
  const n = Number(second)

  switch (kind) {
    case 'np':
      return { kind: 'newProject', flow: first, index: n }
    case 'nq':
      return { kind: 'newPage', flow: first, page: n }
    case 'na':
      return { kind: 'newAgent', flow: first, index: n }
    case 'sp':
      return { kind: 'sessionsProject', flow: first, index: n }
    case 'sq':
      return { kind: 'sessionsPage', flow: first, page: n }
    case 'so':
      return { kind: 'sessionsOpen', flow: first, index: n }
    default:
      return null
  }
}
