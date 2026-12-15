import type { InfiniteData, QueryClient } from '@tanstack/react-query'
import type { GetApiSessionsIdMessagesStatus200 } from '@/shared/api/generated/types/GetApiSessionsIdMessages'
import type { SessionTurn } from '@/shared/api/generated/types/SessionTurn'
import type { SessionMessage } from '../hooks/use-sessions'
import { promptModeOf } from './prompt-mode'

/**
 * The cached shape for a session's transcript, and the one key it lives
 * under — owned entirely by this module so nothing else has to know that a
 * session's messages are paginated at all.
 *
 * `MessagesPageParam` is `number | undefined` rather than a bare `number`:
 * `undefined` is a real cursor value (the initial "newest `limit`" page has
 * no `seq` to anchor on yet), not only the `getPreviousPageParam` "no more
 * pages" sentinel — that stop condition is decided from a page's own
 * `hasOlder` flag instead (see `useSessionMessages` in `use-sessions.ts`), so
 * the two meanings of `undefined` never have to be told apart.
 */
export type MessagesPage = GetApiSessionsIdMessagesStatus200
export type MessagesPageParam = number | undefined
export type MessagesData = InfiniteData<MessagesPage, MessagesPageParam>

/**
 * The one cache key every page of a session's transcript is written under.
 *
 * Deliberately NOT the generated `getApiSessionsIdMessagesQueryKey`: kubb
 * folds `query` into that key, so `{ limit: 100 }` and `{ before: 40, limit:
 * 100 }` would each own their own cache entry instead of landing in the one
 * `InfiniteData` every page of a session belongs to. The `'infinite'` suffix
 * is not decorative: without it this key is identical to the generated one
 * for the no-cursor case (`limit` alone), and a plain `useQuery` landing on
 * that key would read or write an `InfiniteData` as though it were a bare
 * `MessagesPage`.
 */
export function sessionMessagesKey(sessionId: string) {
  return [{ url: '/api/sessions/:id/messages', params: { id: sessionId } }, 'infinite'] as const
}

/**
 * Whether two deliveries of the message at the same `seq` are the same
 * message, cheaply.
 *
 * `payload` is written once when a message row is created and, with one
 * exception, never patched — the runner's in-place UPDATEs on the messages
 * table touch `pending` on the just-sent prompt row and nothing else. So a
 * message's identity for a given `seq` is described by these scalars; comparing
 * them is a complete equality check, not an approximation, and it never has to
 * walk a `payload` that can be megabytes of Bash output just to conclude "yes,
 * still the same".
 *
 * The exception is a prompt sent as Auto: when its turn starts, the worker
 * merges the decision (`mode`, `modeDecision`) into the payload and republishes
 * the prompt at the same `seq`. That event can arrive with every scalar above
 * unchanged — `pending` has already flipped if the same turn start published
 * the prompt for its attachments — so it would be dropped as a replay and the
 * badge would stay on "Auto…" until a reload. A prompt's payload is small, and
 * only those two fields are compared.
 *
 * `files` is the other thing that changes after a prompt is written: the turn
 * that announces attachments links them and republishes the prompt with them.
 * Usually `pending` flips in the same event, but a tab that refetched between
 * the claim and that republish already holds the prompt with `pending: false`
 * and no files — and would drop the event that carries the chips.
 *
 * `delivery` and `steeredIntoId` are the last two: a message sent while a turn
 * runs is published as `steering`, and the same row is published again at the
 * same `seq` once the agent has read it (`delivered`) or the run stopped before
 * it did (`unread`). Every scalar above can be unchanged between the two, so
 * without them in this check the second frame would read as a replay and the
 * message would say "sending to the running turn" until a reload.
 */
function sameMessage(a: SessionMessage, b: SessionMessage): boolean {
  return (
    a.pending === b.pending &&
    a.title === b.title &&
    // Written once with the row, so normally equal — except across a rolling
    // deploy, where an instance from before the field existed sends the same
    // message without it; the copy that has it must not be dropped as a replay.
    (a.turnId ?? null) === (b.turnId ?? null) &&
    (a.delivery ?? null) === (b.delivery ?? null) &&
    (a.steeredIntoId ?? null) === (b.steeredIntoId ?? null) &&
    a.type === b.type &&
    a.parentToolUseId === b.parentToolUseId &&
    a.createdAt === b.createdAt &&
    sameFiles(a.files, b.files) &&
    (a.type !== 'prompt' || samePromptMode(a.payload, b.payload))
  )
}

function sameFiles(a: SessionMessage['files'], b: SessionMessage['files']): boolean {
  const x = a ?? []
  const y = b ?? []
  if (x.length !== y.length) return false
  return x.every((file, i) => {
    const other = y[i]
    return other !== undefined && file.id === other.id && file.status === other.status
  })
}

function samePromptMode(a: unknown, b: unknown): boolean {
  const x = promptModeOf(a)
  const y = promptModeOf(b)
  return (
    x.mode === y.mode &&
    x.decision?.verdict === y.decision?.verdict &&
    x.decision?.reason === y.decision?.reason
  )
}

/**
 * Merge a batch of arrivals into a flat, ascending list, keyed on `seq`.
 *
 * A pure function (no QueryClient, no notion of a page) so the no-op case is
 * unit-testable: a message replayed unchanged at a `seq` already present must
 * return the exact same array reference, not a new one. `Transcript` is
 * memoised on that identity, so a new array on every replayed message was
 * rebuilding the whole tree — `buildTranscript()` over every message in the
 * session — for no visible change, on every stream (re)connect. A genuine
 * change still produces a new array, exactly as before.
 *
 * Kept flat rather than taught to operate on `InfiniteData` directly: the
 * merge itself is genuinely about a list, and `appendStreamedMessage` below is
 * the one place that needs to know it always applies to the *last* page — the
 * live tail — so pagination stays a fact this function never has to carry.
 */
export function mergeSessionMessages(
  existing: SessionMessage[] | undefined,
  incoming: SessionMessage[],
): SessionMessage[] {
  let list = existing ?? []
  for (const message of incoming) {
    const at = list.findIndex((m) => m.seq === message.seq)
    if (at !== -1) {
      const current = list[at]
      if (current && sameMessage(current, message)) continue
      list = list.slice()
      list[at] = message
      continue
    }
    // Append, then sort only when it actually arrived out of order.
    const next = [...list, message]
    const previous = next[next.length - 2]
    list = previous && previous.seq > message.seq ? next.sort((a, b) => a.seq - b.seq) : next
  }
  return list
}

/**
 * Highest `seq` cached for a session, or `-1` if nothing is cached yet.
 *
 * The stream (use-session-stream.ts) seeds its own cursor from this: `-1`
 * makes it ask the backend for `after=-1`, replaying the whole transcript,
 * which is the right answer only when the cache is genuinely empty. Walks
 * every page rather than trusting the last one to hold the highest `seq`,
 * for the same reason the old flat-array version walked the whole array
 * rather than reading its last element: nothing here guarantees arrival
 * order equals `seq` order.
 */
export function newestCachedSeq(queryClient: QueryClient, sessionId: string): number {
  const pages = queryClient.getQueryData<MessagesData>(sessionMessagesKey(sessionId))?.pages ?? []
  let max = -1
  for (const page of pages) {
    for (const message of page.messages) max = Math.max(max, message.seq)
  }
  return max
}

/**
 * Whether a `loadOlder` (backward) page fetch is in flight for this
 * session's transcript — the one query-core state `appendStreamedMessage`
 * below has to avoid racing: it snapshots `state.data.pages` the instant it
 * starts and replaces the whole `InfiniteData` with that snapshot on
 * resolution (`infiniteQueryBehavior`'s `addToStart`), discarding any write
 * made while it was in flight.
 *
 * Read off `fetchMeta.fetchMore.direction` rather than the coarser
 * `queryClient.isFetching({ queryKey })`: `loadOlder` is, in practice, the
 * only fetch this query ever performs after its initial load (`staleTime:
 * Infinity` on `useSessionMessages` means nothing here is ever stale enough
 * for react-query's own background refetches to fire, and nothing in this
 * codebase invalidates this key), so the two checks agree today — but naming
 * the direction records *why* a write is unsafe rather than merely *when*
 * one happened to be observed. A plain "is this key fetching" would also
 * defer around some future fetch added to this query without anyone having
 * decided it needed to; this way, that decision still has to be made on
 * purpose. A named export, not a raw call site in `use-session-stream.ts`,
 * because the cache key and shape are this module's to know, not the
 * stream's.
 */
export function isFetchingOlderPage(queryClient: QueryClient, sessionId: string): boolean {
  const state = queryClient.getQueryState<MessagesData>(sessionMessagesKey(sessionId))
  return state?.fetchStatus === 'fetching' && state.fetchMeta?.fetchMore?.direction === 'backward'
}

/**
 * Merge streamed arrivals into the cached pages.
 *
 * Streamed messages are always newer than whatever pagination has loaded so
 * far — the stream's own cursor is seeded from `newestCachedSeq`, above — so
 * they always belong in the *last* page, the live tail that `selectMessages`
 * (use-sessions.ts) flattens in last. Every page this does not touch keeps
 * its own array reference: react-query's structural sharing and `select`'s
 * memoisation both key off which elements moved, and reallocating an
 * untouched older page would defeat both for nothing — the reader is not
 * rereading page 1 just because page 4 grew.
 *
 * Guards against the `loadOlder` race directly, rather than trusting every
 * caller to check `isFetchingOlderPage` first: a `loadOlder` fetch snapshots
 * `state.data.pages` the instant it starts and, on resolution, replaces the
 * whole `InfiniteData` with that snapshot plus the new page (query-core's
 * `addToStart`) — a `setQueryData` landing in between is not merged into
 * that result, it is discarded outright, no matter who made it or how soon
 * after. There is no write that survives that window, so this does not
 * attempt one: it waits for the fetch to settle and re-runs itself once it's
 * safe. `use-session-stream.ts` also checks the same flag before ever
 * calling in here, so in the normal (EventSource) path every arrival during
 * a slow fetch piles into its own buffer and lands as one write instead of
 * one deferred subscription per animation frame — but that is an efficiency
 * the stream buys for itself, not a precondition this relies on.
 */
export function appendStreamedMessage(
  queryClient: QueryClient,
  sessionId: string,
  messages: SessionMessage[],
): void {
  if (messages.length === 0) return
  if (isFetchingOlderPage(queryClient, sessionId)) {
    const unsubscribe = queryClient.getQueryCache().subscribe(() => {
      if (isFetchingOlderPage(queryClient, sessionId)) return
      unsubscribe()
      appendStreamedMessage(queryClient, sessionId, messages)
    })
    return
  }
  queryClient.setQueryData<MessagesData>(sessionMessagesKey(sessionId), (existing) => {
    if (!existing) {
      // `enabled` gates the stream on the messages query's own `isSuccess`, so
      // this should not happen in practice — seeded here anyway rather than
      // silently dropping the arrival if it ever does.
      return {
        pages: [{ messages: mergeSessionMessages(undefined, messages), hasOlder: false }],
        pageParams: [undefined],
      }
    }
    const lastIndex = existing.pages.length - 1
    const last = existing.pages[lastIndex]
    if (!last) {
      // Same call as the `!existing` branch above, and for the same reason:
      // an `InfiniteData` that has pages but none of them are "the last one"
      // only happens with `pages: []`, and dropping the arrival there is
      // exactly what that branch already refuses to do. Nothing in the app
      // produces a zero-page cache today — the initial fetch always returns
      // at least one page, empty or not — so this is unreachable in
      // practice; cheap enough to handle anyway rather than leave a silent
      // drop sitting next to a branch that explicitly rejects one.
      return {
        ...existing,
        pages: [{ messages: mergeSessionMessages(undefined, messages), hasOlder: false }],
        pageParams: [undefined],
      }
    }
    const mergedTail = mergeSessionMessages(last.messages, messages)
    if (mergedTail === last.messages) return existing // no-op: keep the whole InfiniteData reference too
    const pages = existing.pages.slice()
    pages[lastIndex] = { ...last, messages: mergedTail }
    return { ...existing, pages }
  })
}

const startedMs = (turn: SessionTurn): number => {
  const t = turn.startedAt ? Date.parse(turn.startedAt) : Number.NaN
  return Number.isNaN(t) ? Number.NEGATIVE_INFINITY : t
}

/**
 * Which of two reports of the same turn to keep. A turn only ever moves
 * forward — waiting, started, ended — except when a prompt is claimed again
 * (the reconciler's 'abandoned' revived by a new send), which restarts it with
 * a later start. So: the later start wins, then the further-along state, and
 * on a tie the incoming report, which is never older than what it replaces.
 *
 * Compared rather than "last write wins" because two sources race here: a
 * page fetched while a turn ran, and the live `turns` event that ended it.
 * Whichever lands second must not undo the end.
 */
export function preferTurn(current: SessionTurn, incoming: SessionTurn): SessionTurn {
  const a = startedMs(current)
  const b = startedMs(incoming)
  if (a !== b) return b > a ? incoming : current
  const rank = (turn: SessionTurn) => (turn.endedAt ? 2 : turn.startedAt ? 1 : 0)
  return rank(incoming) >= rank(current) ? incoming : current
}

/**
 * Every turn the loaded pages know about, by id, newest report of each — see
 * `preferTurn`. Sorted by the prompt's position, which is the order turns run.
 */
export function mergeTurns(pages: readonly { turns?: SessionTurn[] }[]): SessionTurn[] {
  const byId = new Map<string, SessionTurn>()
  for (const page of pages) {
    for (const turn of page.turns ?? []) {
      const current = byId.get(turn.id)
      byId.set(turn.id, current ? preferTurn(current, turn) : turn)
    }
  }
  return [...byId.values()].sort((a, b) => a.promptSeq - b.promptSeq)
}

/**
 * A turn's start or end, as the stream reported it, merged into the live tail
 * page's `turns` — the same page `appendStreamedMessage` writes to, guarded
 * against the same `loadOlder` race for the same reason. `mergeTurns` reads
 * every page, so it does not matter that an older page may hold an older
 * report of the same turn: `preferTurn` picks between them.
 */
export function appendStreamedTurns(
  queryClient: QueryClient,
  sessionId: string,
  turns: SessionTurn[],
): void {
  if (turns.length === 0) return
  if (isFetchingOlderPage(queryClient, sessionId)) {
    const unsubscribe = queryClient.getQueryCache().subscribe(() => {
      if (isFetchingOlderPage(queryClient, sessionId)) return
      unsubscribe()
      appendStreamedTurns(queryClient, sessionId, turns)
    })
    return
  }
  queryClient.setQueryData<MessagesData>(sessionMessagesKey(sessionId), (existing) => {
    // Nothing loaded yet: the first page will carry the turns it touches.
    if (!existing) return existing
    const lastIndex = existing.pages.length - 1
    const last = existing.pages[lastIndex]
    if (!last) return existing
    let list = last.turns ?? []
    for (const turn of turns) {
      const at = list.findIndex((t) => t.id === turn.id)
      const current = list[at]
      if (current) {
        const kept = preferTurn(current, turn)
        if (kept === current || sameTurn(current, kept)) continue
        list = list.slice()
        list[at] = kept
      } else {
        list = [...list, turn]
      }
    }
    if (list === last.turns) return existing
    const pages = existing.pages.slice()
    pages[lastIndex] = { ...last, turns: list }
    return { ...existing, pages }
  })
}

function sameTurn(a: SessionTurn, b: SessionTurn): boolean {
  return (
    a.startedAt === b.startedAt &&
    a.endedAt === b.endedAt &&
    a.outcome === b.outcome &&
    a.detail === b.detail
  )
}
