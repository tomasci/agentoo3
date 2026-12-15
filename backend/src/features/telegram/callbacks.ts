// What an inline button carries back to the bot.
//
// Telegram caps `callback_data` at 64 bytes and hands it back verbatim from any
// client, so it holds ids and short tokens, never names, and is parsed like any
// other untrusted input: a string that is not exactly one of these shapes is
// not a callback of ours.
//
// Formats (the part before the first `:` picks the kind):
//   m:<topicId>:<a|c|q>      set a topic's mode to Auto / Code / Talk (stored as 'qa')
//   st:<topicId>             stop the turn running in a topic (the status message's button)
//   sn:<topicId>             an old task confirmation's "Send now" — nothing to send any more; kept so old buttons still answer
//   ck:<sessionId>           open the session a compaction produced, here (the note in the old topic)
//   js:<actionId>            send this Jira draft (its card's button)
//   jx:<actionId>            discard this Jira draft
//   ja:<turnId>              send every Jira draft that turn made and is still waiting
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
// The Jira ones name a draft (or a turn) directly for the same reason, and the
// handler proves it belongs to the session of the topic the button was pressed
// in before touching it (inbound.ts).

import type { RequestedMode } from '@/features/sessions/schema'

export const MAX_CALLBACK_BYTES = 64

export type Callback =
  | { kind: 'mode'; topicId: string; mode: RequestedMode }
  | { kind: 'stop'; topicId: string }
  | { kind: 'sendNow'; topicId: string }
  | { kind: 'compacted'; sessionId: string }
  | { kind: 'jiraSend'; actionId: string }
  | { kind: 'jiraDiscard'; actionId: string }
  | { kind: 'jiraSendAll'; turnId: string }
  | { kind: 'newProject'; flow: string; index: number }
  | { kind: 'newPage'; flow: string; page: number }
  | { kind: 'newAgent'; flow: string; index: number }
  | { kind: 'sessionsProject'; flow: string; index: number }
  | { kind: 'sessionsPage'; flow: string; page: number }
  | { kind: 'sessionsOpen'; flow: string; index: number }
  | { kind: 'cancel'; flow: string }

/** The one character each mode travels as in `m:` data. */
const MODE_TOKEN: Record<RequestedMode, string> = { auto: 'a', code: 'c', qa: 'q' }
// A Map, not an object lookup: `second` is whatever a client sent, and `{}`
// would answer "constructor" or "__proto__" with something that is not a mode.
const MODE_OF_TOKEN = new Map<string, RequestedMode>(
  Object.entries(MODE_TOKEN).map(([mode, token]) => [token, mode as RequestedMode]),
)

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
      data = `m:${callback.topicId}:${MODE_TOKEN[callback.mode]}`
      break
    case 'stop':
      data = `st:${callback.topicId}`
      break
    case 'sendNow':
      data = `sn:${callback.topicId}`
      break
    case 'compacted':
      data = `ck:${callback.sessionId}`
      break
    case 'jiraSend':
      data = `js:${callback.actionId}`
      break
    case 'jiraDiscard':
      data = `jx:${callback.actionId}`
      break
    case 'jiraSendAll':
      data = `ja:${callback.turnId}`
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
    const mode = second === undefined ? undefined : MODE_OF_TOKEN.get(second)
    if (!UUID.test(first) || mode === undefined) return null
    return { kind: 'mode', topicId: first.toLowerCase(), mode }
  }

  if (kind === 'st') {
    // The topic id is all it carries: which session to stop is read from the
    // binding, and whose chat it is is checked against the chat it came from.
    if (!UUID.test(first) || second !== undefined) return null
    return { kind: 'stop', topicId: first.toLowerCase() }
  }

  if (kind === 'sn') {
    // Like `st:`, the topic id is all it carries: the session, the mode and
    // whose chat it is all come from the binding and the chat it was pressed in.
    if (!UUID.test(first) || second !== undefined) return null
    return { kind: 'sendNow', topicId: first.toLowerCase() }
  }

  if (kind === 'ck') {
    // A session id and nothing else. Whose it is, and whether it is one a
    // compaction made, is checked against the database by the handler.
    if (!UUID.test(first) || second !== undefined) return null
    return { kind: 'compacted', sessionId: first.toLowerCase() }
  }

  if (kind === 'js' || kind === 'jx' || kind === 'ja') {
    // One id each. Whose draft (or turn) it is is checked by the handler.
    if (!UUID.test(first) || second !== undefined) return null
    const id = first.toLowerCase()
    if (kind === 'js') return { kind: 'jiraSend', actionId: id }
    if (kind === 'jx') return { kind: 'jiraDiscard', actionId: id }
    return { kind: 'jiraSendAll', turnId: id }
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
