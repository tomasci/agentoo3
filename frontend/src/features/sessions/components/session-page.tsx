import { useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate } from '@tanstack/react-router'
import { useAtom } from 'jotai'
import { InfoIcon, OctagonXIcon } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useEditorStop } from '@/features/editor'
import { useJiraActions, useProjectJira } from '@/features/jira'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { getApiSessionsIdQueryKey } from '@/shared/api/generated/hooks/useGetApiSessionsId'
import {
  ActionsMenu,
  Code,
  ConfirmDialog,
  type DefinitionItem,
  DefinitionList,
  Loading,
  StatusBadge,
  toast,
} from '@/shared/components'
import { formatDateTime } from '@/shared/lib/date'
import { composerModeAtom } from '@/shared/store/ui'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Button, buttonVariants } from '@/shared/ui/button'
import {
  Popover,
  PopoverContent,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '@/shared/ui/popover'
import { Spinner } from '@/shared/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/shared/ui/tooltip'
import { useCompactSession } from '../hooks/use-compact-session'
import { useSessionDraft } from '../hooks/use-session-draft'
import { attachesSettled, useAttachmentUploads, useSessionFiles } from '../hooks/use-session-files'
import { useSessionStream } from '../hooks/use-session-stream'
import {
  useDeleteSession,
  useInterruptSession,
  useMarkSessionSeen,
  useSendMessage,
  useSession,
  useSessionMessages,
} from '../hooks/use-sessions'
import { useTurnMode } from '../hooks/use-turn-mode'
import { useUsedPanel } from '../hooks/use-used-panel'
import { shouldSuggestCompaction } from '../lib/compaction'
import { sessionMessagesKey } from '../lib/message-cache'
import { STATUS_TONE } from '../lib/status'
import { type BusyNote, busyNote, runningTurnMode } from '../lib/steering'
import { attachedTaskKeys } from '../lib/used-files'
import { CompactSessionButton } from './compact-session-button'
import { CompactSuggestion } from './compact-suggestion'
import { Composer } from './composer'
import { SessionTitle } from './session-title'
import { Transcript } from './transcript'
import { UsedInSession, UsedPanelToggle } from './used-panel'

const BUSY = ['queued', 'running']

// Spelled out as literals, so the i18n parity tests (and a grep) still find
// every key in this file; `satisfies` makes a note added to `BusyNote` fail
// typecheck here instead of rendering nothing.
const BUSY_NOTE_KEY = {
  into: 'sessions.steering.noteInto',
  after: 'sessions.steering.noteAfter',
  intoIfAuto: 'sessions.steering.noteAuto',
  intoIfSame: 'sessions.steering.noteUnknown',
} as const satisfies Record<BusyNote, string>

/**
 * A row's position relative to the *viewport*, not its `offsetTop` in the
 * document: where the engine's own scroll anchoring has already compensated
 * for a prepend (Chrome, Firefox), this delta comes out zero and the
 * caller's write is a no-op. That is what makes it safe to reapply — the
 * correction below, and `onScroll`'s own re-recording of it while a fetch is
 * still in flight — on both the browsers that anchor and the one that (as of
 * this writing) does not.
 */
function offsetOf(el: HTMLElement, scroller: HTMLElement): number {
  return el.getBoundingClientRect().top - scroller.getBoundingClientRect().top
}

/**
 * The row a `requestOlder` prepend should anchor its scroll compensation on:
 * the bottom-most `[data-transcript-row]` (tagged in transcript.tsx, one per
 * top-level node, in document order) at least partly inside the viewport.
 *
 * Bottom-most, not first: `buildTranscript` can restructure the first row
 * when an older page heals a turn split across the page boundary, so it can
 * vanish from the DOM entirely once that page lands — anchoring on it would
 * leave nothing to reattach to. Nothing between a visible row and the
 * viewport's bottom edge can change size, so this row's offset delta is
 * exactly the shift the reader experiences.
 *
 * Returns `null` — no anchor, no compensation, rather than a guess — for a
 * transcript shorter than the viewport (nothing yet qualifies) or before this
 * attribute exists in the tree at all.
 *
 * Exported for tests/scroll-anchor.test.ts; nothing else imports it.
 */
export function pickAnchor(el: HTMLElement): { el: HTMLElement; offset: number } | null {
  // A row inside an open work block's trace is a candidate too
  // (`data-transcript-anchor`, work-block.tsx): the block is one top-level row
  // however tall it is open, and an older page can add steps *inside* it — the
  // turn it holds started above the window — which pushes the reader's step
  // down while the block's own top stays put. Anchoring on the step instead
  // is what keeps "nothing between the anchor and the viewport's bottom edge
  // changes size" true there as well.
  const rows = el.querySelectorAll<HTMLElement>('[data-transcript-row], [data-transcript-anchor]')
  const bottomEdge = el.getBoundingClientRect().bottom
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]
    if (row && row.getBoundingClientRect().top < bottomEdge) {
      return { el: row, offset: offsetOf(row, el) }
    }
  }
  return null
}

/**
 * Whether the sentinel is still inside the zone the IntersectionObserver
 * below watches — one viewport height above the container's own visible top
 * edge, mirroring its `rootMargin` (the two are kept in sync by hand; see
 * that effect's own comment). A page that lands while this is still true
 * would otherwise never be asked about again: an IntersectionObserver only
 * fires on a *transition* into intersection, and a normal-speed scroll
 * reaching the top before a fetch lands, or a page that adds a lot of
 * history but only a little rendered height (a long page collapsing into one
 * grouped, collapsed task row), both leave the sentinel exactly where it
 * already was.
 */
function inLoadZone(sentinel: HTMLElement, scroller: HTMLElement): boolean {
  return offsetOf(sentinel, scroller) >= -scroller.clientHeight
}

// `projectId` stays in the prop type — the route still supplies it — but is no
// longer destructured: the only thing that read it was the back-to-list button.
export function SessionPage({ sessionId }: { projectId: string; sessionId: string }) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const session = useSession(sessionId)
  const messages = useSessionMessages(sessionId)
  const send = useSendMessage(sessionId)
  const interrupt = useInterruptSession(sessionId)
  // Needs `projectId` too, unlike every other hook here, which is why it is
  // declared with a fallback rather than after the `session.data` guard
  // below: hooks cannot be called conditionally, and by the time the "Stop
  // editor" menu item that actually calls `mutate` can render at all,
  // `session.data` — and so this hook's real `projectId` — is guaranteed to
  // be in.
  const stopEditor = useEditorStop(session.data?.projectId ?? '', sessionId)
  // Same fallback reasoning as `stopEditor` above: the Delete menu item can
  // only ever be selected once `session.data` is in, but the hook itself has
  // to be called on every render regardless.
  const remove = useDeleteSession(session.data?.projectId ?? '')
  const [confirmDelete, setConfirmDelete] = useState(false)
  // Same fallback reasoning as `stopEditor` above: it navigates to and
  // refreshes the list of this session's project, which is only known once
  // `session.data` is in — but the buttons that call `start` only render after
  // that, and the hook has to be called on every render regardless. Its state
  // is keyed on `sessionId` inside, since this component is not remounted
  // between sessions.
  const compact = useCompactSession(sessionId, session.data?.projectId ?? '')
  // Gated on the messages query's own success, not just mount: opening the
  // stream before that first page has landed leaves nothing in the cache to
  // seed `lastSeq` from, so the backend treats it as a brand new reader and
  // replays the entire transcript down the stream on top of the REST fetch
  // that just did the same thing.
  useSessionStream(sessionId, messages.isSuccess)
  // What the agent did in Jira, for the cards under each turn. Asked for in
  // every session, not only those of a project with Jira now: a project whose
  // Jira was removed still has the history of what was done.
  const jiraActions = useJiraActions(sessionId)

  const markSeen = useMarkSessionSeen()
  // Guards a duplicate POST while one is actually in flight — cleared the
  // instant that POST settles, so it says nothing about whether the *result*
  // it was for has already been marked (see `markedSettledAtRef` below,
  // which is the guard that actually closes this race).
  const markingSeenRef = useRef(false)
  // The `settledAt` this page has already marked seen for this session —
  // `undefined` until the first success. `markingSeenRef` alone is not
  // enough: a stream `status` event (use-session-stream.ts) can refetch this
  // row while the seen POST is still pending, reading the server's
  // pre-write state (still `unchecked: true`, same `settledAt`); query-core
  // does not guarantee that GET's response lands *before* the POST's own, so
  // it can arrive after `markingSeenRef` has already been reset by the
  // POST's `onSettled`, reinstating `unchecked: true` in the cache with
  // nothing new to say. Keying on `settledAt` rather than a boolean is what
  // lets a *later* turn — a genuinely new `settledAt` — still get marked.
  const markedSettledAtRef = useRef<string | null | undefined>(undefined)
  const unchecked = session.data?.unchecked ?? false
  const settledAt = session.data?.settledAt ?? null
  // `SessionRoute` renders this component with no key (see the session-switch
  // layout effect above, same reasoning), so both guards have to be reset by
  // hand on a session switch — left alone, a session opened right after one
  // whose result happened to share a `settledAt` (or simply mid-POST) would
  // read as "already marked" from a result that was never its own.
  // biome-ignore lint/correctness/useExhaustiveDependencies: sessionId is the trigger, not a value read inside
  useEffect(() => {
    markingSeenRef.current = false
    markedSettledAtRef.current = undefined
  }, [sessionId])
  // Bookkeeping, not something the operator asked for: a settled turn reads
  // as "checked" the instant the operator can actually see it on this page.
  // Fires once now — covering a session that was already unchecked when this
  // page mounted, or one a stream `status` event just flipped while the tab
  // was already visible — and again on every `visibilitychange` while
  // `unchecked` is still true, covering a turn that settled while this tab
  // sat hidden behind another.
  // biome-ignore lint/correctness/useExhaustiveDependencies: markSeen.mutate is a fresh function identity every render; only sessionId/unchecked/settledAt should retrigger this
  useEffect(() => {
    if (!unchecked || settledAt === markedSettledAtRef.current) return
    const attempt = () => {
      if (markingSeenRef.current || document.visibilityState !== 'visible') return
      markingSeenRef.current = true
      markSeen.mutate(
        { path: { id: sessionId } },
        {
          onSuccess: (data) => {
            markedSettledAtRef.current = data.settledAt
          },
          onSettled: () => {
            markingSeenRef.current = false
          },
        },
      )
    }
    attempt()
    document.addEventListener('visibilitychange', attempt)
    return () => document.removeEventListener('visibilitychange', attempt)
  }, [unchecked, settledAt, sessionId])

  const files = useSessionFiles(sessionId)
  // Whether the composer's `+` offers Jira. Asked here, not inside the
  // composer, so it stays a component that renders what it is handed; and with
  // the same empty-id fallback as the hooks above, since it runs before
  // `session.data` is known. While it loads, or if it fails, there is simply no
  // Jira option — the one-click file button is what the composer falls back to.
  const projectJira = useProjectJira(session.data?.projectId ?? '')
  // This tab's own uploads and task saves still in flight or failed — what the
  // server cannot know about yet. Everything else the session has comes from the
  // files list above; the panel shows the two merged (use-used-panel.ts).
  const uploads = useAttachmentUploads(sessionId)
  const usedPanel = useUsedPanel(files.data?.files, uploads.uploads)
  const attachedJiraKeys = useMemo(
    () => attachedTaskKeys(files.data?.files, uploads.uploads),
    [files.data?.files, uploads.uploads],
  )
  // The composer's own text for this session — see use-session-draft.ts's
  // own comment on why this is `useSyncExternalStore`, not a `useState`.
  const draft = useSessionDraft(sessionId)
  // Per-browser, not per-session — a reader who prefers editing raw
  // markdown expects every session's composer to open that way, not just
  // the one they were last on.
  const [composerMode, setComposerMode] = useAtom(composerModeAtom)
  // Auto, Code or Talk for the next message — per session and in memory only,
  // see use-turn-mode.ts.
  const [turnMode, setTurnMode] = useTurnMode(sessionId)

  const [error, setError] = useState<string | null>(null)
  // Messages sent while something was still being attached, held until it has
  // landed (see `submit`). A count, not a flag: two sends can be held at once.
  const [heldForAttaches, setHeldForAttaches] = useState(0)
  // Whether this page is still on screen, for a held send that lands after the
  // reader moved on: its failure then has nowhere to show but a toast.
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const scroller = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  // Guards `requestOlder` against re-entry — not only while the fetch itself
  // is in flight, but through the gap after it resolves and before React
  // commits the page it produced. `.then()` below only opens this back up for
  // a settle nothing is coming to commit (an error, or a page that made no
  // progress); a settle that DID make progress leaves it closed until the
  // `oldestSeq` layout effect actually processes that commit. Without that,
  // a fresh IntersectionObserver entry — or anything else automatic —
  // landing in that gap could issue a second request before the first one's
  // own `anchor`/`lastRequestedBefore` have even been read, overwriting both
  // out from under a correction that has not happened yet. `messages.
  // isLoadingOlder` (react-query's own flag) is no substitute: it flips at
  // the same "promise resolved" instant this ref used to, one render before
  // the commit this one now waits for.
  const loadingOlder = useRef(false)
  // The row `requestOlder` picked to anchor a prepend on, and the viewport
  // offset it had at that moment (see `pickAnchor`/`offsetOf` above). `null`
  // means "no prepend to compensate for" — the ordinary case of every render
  // that is not that one. Kept live by `onScroll` below while a fetch is in
  // flight, so scrolling during the fetch is preserved rather than fought.
  const anchor = useRef<{ el: HTMLElement; offset: number } | null>(null)
  // The `before` cursor of the most recent request-older fetch this
  // component has issued and not yet fully accounted for — `undefined`
  // whenever there is none. Closes two different bugs at once:
  //
  // Structural progress (a fetch chain has to end on its own, no matter what
  // the backend does): an *automatic* continuation below may only fire with
  // a candidate cursor strictly older than this one, so a chain is bounded
  // by how far `seq` can still fall rather than by trusting any one fetch to
  // eventually admit "no more" honestly.
  //
  // Whose settle this is: the `oldestSeq`-keyed layout effect below fires for
  // *any* reason `oldestSeq` changes identity — the initial page landing, a
  // session switch (see the layout effect further down that clears this on
  // `sessionId`), or a genuine older-page fetch settling — and only the last
  // of those has anything here to correct or recheck. Left `undefined`
  // except while such a fetch is outstanding or has just landed, this is
  // also what that effect reads to tell the three apart.
  const lastRequestedBefore = useRef<number | undefined>(undefined)
  // Bumped every time `requestOlder` actually dispatches a fetch (captured
  // by that call's own closure), and once more by the session-switch effect
  // below on every `sessionId` change. Its `.then()` compares its own
  // capture against the live value before touching `loadingOlder`/`anchor`/
  // `lastRequestedBefore` — a fetch a *later* call has already superseded
  // (the geometric re-check firing again before this one's callback runs, or
  // a session switch abandoning it outright) has nothing current left to say
  // about any of them, and touching them anyway is exactly how one race would
  // clobber a request nothing here is waiting on any more. An unmount needs
  // no entry here of its own: nothing left running after one can still read
  // these refs, and any future remount starts every one of them, this
  // counter included, fresh at its own initial value.
  const olderRequestId = useRef(0)
  // The `before` cursor of the most recent settle that made *no* progress —
  // `undefined` once the chain has moved past it. An automatic trigger
  // (the sentinel's own observer, or the continuation the `oldestSeq` effect
  // below issues on itself) may never repeat this exact cursor: nothing about
  // *why* it would work this time has changed, and a plain rescroll back
  // into the zone is not a reason to believe otherwise. A manual click is
  // read as a person deciding to try again anyway, and is not gated on this.
  const noProgressCursor = useRef<number | undefined>(undefined)
  // The observer the effect below builds, kept live so a settle that made
  // progress can force it to look at the sentinel again — see that effect's
  // own comment on why a plain transition-only observer is not enough on its
  // own. `null` outside the window the sentinel is actually mounted in.
  const observerRef = useRef<IntersectionObserver | null>(null)
  // The oldest loaded message's own seq, not `messages.messages` itself: it
  // moves only when a page is *prepended* (a lower seq now leads the array),
  // and is untouched by the stream appending at the tail — which is exactly
  // the distinction that keeps the layout effect below from ever firing for
  // the wrong reason and fighting the pin-to-bottom effect. Computed here,
  // ahead of `requestOlder`, because `requestOlder` needs its *current* value
  // (captured before the fetch) to later tell whether that fetch actually
  // prepended anything.
  const oldestSeq = messages.messages[0]?.seq
  // True from the moment a finger touches the transcript until 200ms after it
  // — or the momentum it left behind — stops moving things. Suppresses the
  // pin-to-bottom effect for that whole window: a `scrollTop` write while iOS
  // is still mid-gesture is what turns "content grew" into a fight the
  // reader loses.
  const interacting = useRef(false)
  const interactionTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearInteractionTimer = () => {
    if (interactionTimer.current !== null) {
      clearTimeout(interactionTimer.current)
      interactionTimer.current = null
    }
  }

  // Shared by both places that pin the transcript to the bottom — the effect
  // below, and the interaction timer's own catch-up once a gesture ends. A
  // single write, not a loop: every row renders at its real height as soon
  // as it commits (see transcript.tsx), so there is nothing left that could
  // still be resolving a frame later for a second pass to catch.
  const pinToBottom = () => {
    const el = scroller.current
    if (!el) return
    el.scrollTop = el.scrollHeight - el.clientHeight
  }

  // (Re)arms the 200ms window that closes a touch interaction. iOS keeps
  // delivering `scroll` events well after a finger lifts (momentum), so
  // `onScroll` below restarts this timer for as long as that continues — only
  // once nothing has moved for the full 200ms is the gesture actually over.
  const armInteractionTimer = () => {
    clearInteractionTimer()
    interactionTimer.current = setTimeout(() => {
      interactionTimer.current = null
      interacting.current = false
      // Whatever arrived while the guard was up is not left stranded
      // off-screen — one write here, not an ongoing follow: the pin effect
      // below declined to run while this was armed, and nothing re-arms it
      // except a genuine new arrival.
      if (pinned.current) pinToBottom()
    }, 200)
  }

  // Fetches one older page, anchoring the scroll on `pickAnchor` before it
  // lands. `startedAtSeq` is captured now, synchronously, rather than read
  // from `oldestSeq` inside `.then()` below: react-query has already written
  // that fetch's result into the cache by the time its promise settles, but
  // React may not have re-rendered from it yet, so `oldestSeq` read there
  // could already be one fetch ahead of the value this call actually needs —
  // "what was oldest when *this* fetch started".
  const requestOlder = (auto = true) => {
    const el = scroller.current
    // `hasPreviousPage`, not `hasOlder`: the latter is only ever the *first*
    // loaded page's own flag, so a page that ever comes back empty while
    // still claiming `hasOlder: true` would leave this guard permanently
    // open on a button that can no longer fetch anything (`getPreviousPageParam`
    // has nothing to anchor on and returns `undefined` forever). `hasPreviousPage`
    // is derived from that same function, so it is false in exactly the cases
    // where fetching again would be a no-op.
    if (!el || loadingOlder.current || !messages.hasPreviousPage) return
    // See `noProgressCursor`'s own comment: every automatic caller (the
    // sentinel's observer defaults `auto` to `true`; so does the continuation
    // below) is bound by it, the button's `onClick` is the one call site that
    // passes `false`.
    if (auto && oldestSeq !== undefined && oldestSeq === noProgressCursor.current) return
    loadingOlder.current = true
    anchor.current = pickAnchor(el)
    // A prepend is a scrollback read, never "stay pinned to the bottom" — even
    // a short first page that fits the whole viewport reads as `pinned` under
    // the at-bottom heuristic below, and without this it would get yanked
    // back down the moment older history landed above it. The `oldestSeq`
    // layout effect below recomputes it from the geometry actually committed
    // once this fetch lands, so a reader who never left the bottom in the
    // first place gets it back rather than staying stranded off it.
    pinned.current = false
    const startedAtSeq = oldestSeq
    lastRequestedBefore.current = startedAtSeq
    const myRequestId = ++olderRequestId.current
    void messages.loadOlder().then((result) => {
      // A later call — the geometric re-check below, most likely, or a
      // session switch — has already moved on from this fetch. Its own
      // `.then()` (or the session-switch effect) already owns
      // `loadingOlder`/`anchor`/`lastRequestedBefore` now; touching any of
      // them here would race whichever of those actually is current.
      if (olderRequestId.current !== myRequestId) return
      // The button/alert stay up as the manual retry — automatically
      // retrying a fetch that just failed is exactly the loop "must not
      // stall" did not ask for.
      if (result.isFetchPreviousPageError) {
        loadingOlder.current = false
        anchor.current = null
        lastRequestedBefore.current = undefined
        return
      }
      // `result.data` is `select`'s own flattened shape (`selectMessages` in
      // use-sessions.ts), so its first message's `seq` already *is* the
      // post-fetch `oldestSeq` — read from the settled fetch's own result
      // rather than from `messages` in this closure, which is not
      // guaranteed fresh here (see this function's own comment above).
      if (result.data?.messages[0]?.seq === startedAtSeq) {
        // Nothing was prepended — an emptied page, most likely, while
        // `hasPreviousPage` still claimed more (a cancelled fetch resolving
        // with the data it started with, unchanged, lands here too — it is
        // no different from an emptied page as far as "did this move
        // anything" is concerned). `oldestSeq` never moved, so the layout
        // effect below never runs to pick this up: no correction is due, and
        // no commit is coming to close the guard for, which makes this the
        // one place left to close it. This is where the chain ends instead
        // of asking again with the very same cursor — which is exactly the
        // loop that used to grow without bound.
        loadingOlder.current = false
        anchor.current = null
        lastRequestedBefore.current = undefined
        noProgressCursor.current = startedAtSeq
        return
      }
      // Progress made: a commit is coming, so `loadingOlder` is left closed
      // rather than cleared here — see its own comment for why the instant a
      // promise resolves is already too early. `lastRequestedBefore` is left
      // at `startedAtSeq` for the `oldestSeq` layout effect below to compare
      // its own candidate continuation against, and that same effect is what
      // finally reopens `loadingOlder` once it has actually processed this
      // commit — that effect, not this callback, is what decides whether the
      // chain goes on. `noProgressCursor` is cleared rather than left stale:
      // `oldestSeq` has moved past whatever it held, so it would never have
      // compared equal again regardless, but a stale value here is a trap
      // for the next reader of this code, not for this component.
      noProgressCursor.current = undefined
    })
  }

  // The IntersectionObserver set up in the effect below is created once per
  // sentinel mount, so it has to reach the *current* `requestOlder` (and the
  // `messages` it closes over) through a ref rather than by closing over this
  // render's copy directly — otherwise it would keep testing `hasPreviousPage`
  // from whichever render happened to mount the sentinel, forever. Assigned
  // directly during render rather than in an effect: the write is idempotent
  // (the exact same function shape every time), so StrictMode's double render
  // costs nothing, and nothing ever reads it during render — only from inside
  // the observer's own callback, well after this render has committed.
  const requestOlderRef = useRef(requestOlder)
  requestOlderRef.current = requestOlder
  // The same fetch from inside a work block whose turn started above the
  // loaded window ("Load earlier steps"). Stable through the ref, because
  // `Transcript` is memoised; `false` because it is a click, like the button
  // above the transcript, not the sentinel's automatic call.
  const loadEarlierSteps = useCallback(() => requestOlderRef.current(false), [])

  // The zero-height marker rendered immediately before `.loadOlder`, only
  // while `messages.hasPreviousPage` — so the observer disappears with the
  // affordance instead of needing to be told to stop separately.
  //
  // The ref callback below only *records* the node — it does not build the
  // IntersectionObserver itself. React attaches refs bottom-up within a
  // commit (children before parents), so on a warm cache (`staleTime:
  // Infinity` on both `useSession` and `useSessionMessages` — see those
  // hooks) a revisited session's very first render already has data and
  // mounts `.scroll`, the sentinel and the transcript all in the *same*
  // commit. Reading `scroller.current` from the sentinel's own ref callback
  // at that moment reads it before it has been attached — permanently null,
  // since a memoised ref callback is never invoked again once the node's
  // identity stops changing. An effect runs only after every ref in the
  // commit, child and parent alike, has been attached, which is what makes
  // reading `scroller.current` there safe. Do not move this back into the
  // ref callback.
  const [sentinelNode, setSentinelNode] = useState<HTMLDivElement | null>(null)

  // `rootMargin` starts the fetch a full viewport height before the sentinel
  // is actually on screen. 300px used to be the margin, and a normal scroll
  // reaches the top well before a fetch that far out can land, which is what
  // left the reader staring at the button. An IntersectionObserver only fires
  // on a *transition* into intersection, so bouncing at a top already reached
  // (iOS rubber-band overscroll) cannot re-fire it — that re-arm rule is why
  // no other threshold is needed, and it is also why a page settling while
  // the sentinel is *already* inside this margin never gets a second
  // callback of its own: the geometric re-check in the `oldestSeq` effect
  // below is what covers that case, using the exact same margin
  // (`inLoadZone`) so the two never disagree about what "in the zone" means.
  // The button stays up as the affordance for a failed fetch (no automatic
  // retry there) and as a fallback should this observer ever not fire.
  // Depends only on `sentinelNode`'s own identity, not `messages.hasPreviousPage`
  // directly: the sentinel unmounts (node becomes `null`) exactly when that
  // flag does, so the node's own transitions already carry it.
  useEffect(() => {
    const root = scroller.current
    if (!sentinelNode || !root) return
    const observer = new IntersectionObserver(
      (entries) => {
        // The *last* entry, not the first: a batch can carry more than one
        // for the same target when the browser has no native scroll
        // anchoring of its own (iOS Safari) to smooth a page's arrival over —
        // the re-observe below can hand back an "outside" entry for the
        // instant it ran, immediately followed, in the same callback, by the
        // very next frame's "inside" once the reader's own scroll carried the
        // sentinel back in. Reading only the first would act on a state that
        // was already stale by the time this callback ran at all.
        const entry = entries[entries.length - 1]
        if (entry?.isIntersecting) requestOlderRef.current()
      },
      { root, rootMargin: '100% 0px 0px 0px', threshold: 0 },
    )
    observer.observe(sentinelNode)
    observerRef.current = observer
    return () => {
      observer.disconnect()
      observerRef.current = null
    }
  }, [sentinelNode])

  // `SessionRoute` renders this component with no `key` (app/project-routes.tsx),
  // so navigating from one session to another reuses this exact instance and
  // every ref above along with it. Left alone, a request-older fetch still in
  // flight for the *old* session at the moment of that switch would settle
  // afterwards and be read by the very next render's `oldestSeq`-keyed layout
  // effect as if it were this (new) session's own settle — the same
  // initial-load misfire that effect's own comment guards against, just
  // reached through a different door. Bumping `olderRequestId` makes that
  // stale fetch's own `.then()` a no-op the moment it does settle, rather
  // than reading refs this reset already moved on from (or, worse, writing
  // to them out from under whatever request the new session goes on to make
  // of its own); the rest of this clears what a no-op `.then()` would
  // otherwise have left behind, giving the newly-opened session the same
  // clean defaults a first mount would have had.
  // biome-ignore lint/correctness/useExhaustiveDependencies: sessionId is the trigger, not a value read inside
  useLayoutEffect(() => {
    anchor.current = null
    loadingOlder.current = false
    lastRequestedBefore.current = undefined
    noProgressCursor.current = undefined
    pinned.current = true
    olderRequestId.current++
  }, [sessionId])

  // Applies the prepend correction recorded in `anchor.current`, then decides
  // whether the chain goes on: this is the one place a `requestOlder` chain
  // actually continues itself (`requestOlder`'s own `.then()` above only ever
  // ends one).
  //
  // Fires for three different reasons `oldestSeq` can change identity — the
  // initial page landing, a session switch, or a genuine older-page fetch
  // settling — and only the last of those has anything here to correct or
  // recheck. `lastRequestedBefore.current` is what tells them apart: it is
  // `undefined` for the first two (nothing has called `requestOlder` yet for
  // *this* session — the layout effect above resets it on every `sessionId`
  // change), and holds the settled fetch's own cursor for the third.
  // biome-ignore lint/correctness/useExhaustiveDependencies: oldestSeq is the trigger, not a value read inside
  useLayoutEffect(() => {
    const el = scroller.current
    const picked = anchor.current
    anchor.current = null
    if (el && picked?.el.isConnected) {
      // Inserting older messages above the viewport pushes everything
      // already on screen down; reassigning `scrollTop` here rather than
      // trusting the browser's own scroll anchoring, which iOS Safari does
      // not implement at all. This is a no-op wherever the browser already
      // anchored (Chrome, Firefox): the anchor row's offset already equals
      // `picked.offset`.
      el.scrollTop += offsetOf(picked.el, el) - picked.offset
    }
    // The anchor row being gone rather than merely pushed down — an older
    // page restructured it, see `pickAnchor`'s own comment — leaves nothing
    // here able to say by how much the reader's position actually moved, so
    // the branch above simply does not run rather than guess.
    const requestedBefore = lastRequestedBefore.current
    if (!el || requestedBefore === undefined) return
    // This settle is spoken for from here on, regardless of whether
    // `requestOlder`'s own `.then()` has actually run yet — query-core
    // resolves that promise on its own schedule, not ordered against React's
    // commit of the very state change this effect is reacting to. Clearing
    // the guard here too is what keeps the continuation just below from
    // tripping over a `.then()` that simply hasn't caught up yet.
    loadingOlder.current = false
    lastRequestedBefore.current = undefined
    // The reader may never have left the bottom at all — a short first page
    // auto-loading more before they have touched the scrollbar, say (see
    // `requestOlder`'s own comment on why this is not decided there).
    // Recomputed from the geometry the correction above just committed, not
    // carried over from whatever `requestOlder` set it to when the fetch
    // started.
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    // Forces the browser to redeliver an initial entry for the sentinel at
    // its own next rendering update, evaluated against wherever the reader
    // has actually scrolled to by then — not the geometry this effect just
    // committed. A page landing inside a long commit frame can push the
    // sentinel just outside `inLoadZone` at the exact instant the check below
    // runs; if the reader's own wheel or fling carries it back inside before
    // the browser's next update, a plain observer never saw an "outside"
    // state to transition *from* and has nothing to call back about — this
    // is what makes it look again anyway, rather than trusting a transition
    // that may never come. Skipped once history is exhausted: nothing is
    // left to watch, and the sentinel is on its way out of the tree in this
    // same commit.
    if (messages.hasPreviousPage && observerRef.current && sentinelNode) {
      observerRef.current.unobserve(sentinelNode)
      observerRef.current.observe(sentinelNode)
    }
    // What just landed can leave the sentinel still inside the load zone: a
    // page of a hundred messages often collapses into very little rendered
    // height (a grouped, collapsed task row), or an ordinary scroll simply
    // outran the fetch. An IntersectionObserver only fires on a *transition*
    // into intersection, so nothing else here will ever ask again on its
    // own; this asks again itself, against the geometry just committed
    // above, instead of waiting on a scroll event that may never come.
    //
    // `oldestSeq < requestedBefore`, not just "did it change": the structural
    // half of not looping forever (`lastRequestedBefore`'s own comment
    // above) — a continuation only ever fires with a cursor strictly older
    // than the one that was just requested, so this chain is bounded by how
    // far `seq` can still fall no matter what a page claims about `hasOlder`.
    if (
      messages.hasPreviousPage &&
      sentinelNode &&
      inLoadZone(sentinelNode, el) &&
      oldestSeq !== undefined &&
      oldestSeq < requestedBefore
    ) {
      requestOlder()
    }
  }, [oldestSeq])

  // Keeps the transcript pinned to the bottom while its content changes. One
  // write is enough now: every row renders at its real height as soon as it
  // commits (see transcript.tsx — there is no `content-visibility` placeholder
  // left to resolve afterwards), so there is nothing left for a follow-up
  // pass to catch the way there was when this held the position open over
  // several frames.
  //
  // Keyed on `messages.messages`' own identity, not a ResizeObserver on the
  // rendered content: `mergeSessionMessages`/`selectMessages`
  // (lib/message-cache.ts, hooks/use-sessions.ts) hand back the exact same
  // array reference for an arrival that changed nothing, so this never fires
  // for a render that has nothing new for it. Given up deliberately along
  // with the ResizeObserver it replaced: a row that grows *without* a new
  // message arriving — a running task's progress note updating in place — is
  // no longer followed. Re-adding that would mean re-adding the
  // write-triggers-resize-triggers-write loop that made the phone case
  // unreasonable in the first place.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pinToBottom is a fresh closure every render (it closes only over refs, so it is never stale); messages.messages is the one thing that should retrigger this
  useLayoutEffect(() => {
    if (!scroller.current || !pinned.current || interacting.current) return
    pinToBottom()
  }, [messages.messages])

  // biome-ignore lint/correctness/useExhaustiveDependencies: clearInteractionTimer is a fresh closure every render (it closes only over the interactionTimer ref); this runs once, on unmount, regardless
  useEffect(() => {
    return () => clearInteractionTimer()
  }, [])

  const onScroll = () => {
    const el = scroller.current
    if (!el) return
    // Follow the transcript only while the reader is already at the bottom,
    // so scrolling up to read something does not get yanked back by the next
    // message.
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    // Keeps the compensation anchored to whatever the reader is looking at
    // right now, not to where they were the instant `requestOlder` fired —
    // scrolling during a slow fetch is ordinary, and this is what preserves it.
    if (anchor.current) anchor.current.offset = offsetOf(anchor.current.el, el)
    // Momentum keeps delivering `scroll` events after a finger lifts; as long
    // as they keep coming, the interaction is not actually over yet.
    if (interacting.current) armInteractionTimer()
  }

  const onTouchStart = () => {
    interacting.current = true
    clearInteractionTimer()
  }
  const onTouchEnd = () => armInteractionTimer()
  const onTouchCancel = () => armInteractionTimer()

  const busy = BUSY.includes(session.data?.status ?? '')
  // The mode the running turn is in, for the composer's note about where a
  // message sent now would go. `null` when it cannot be told — see
  // `runningTurnMode`.
  const runningMode = useMemo(
    () => runningTurnMode(messages.messages, messages.turns, session.data?.status),
    [messages.messages, messages.turns, session.data?.status],
  )

  const submit = () => {
    const value = draft.text.trim()
    // A message is its text: files are attached to the session the moment they
    // are picked, never sent with a message, and the server refuses a blank one.
    if (!value) return
    setError(null)
    // Cleared now, not in `onSuccess`. Enter sends and people carry straight on
    // typing the next prompt, but the clear used to wait for the round-trip to
    // come back — so the box still held the sent text, the next few keystrokes
    // appended to it, and the late `setText('')` then wiped them. Consistently
    // the first two or three characters of every message after the first.
    // Clearing the draft's text removes the draft's localStorage entry
    // entirely (lib/drafts.ts) — a sent prompt leaves nothing behind for a
    // reload to restore.
    draft.setText('')
    pinned.current = true
    // The mode is read here, at send time, so a message sent while a turn is
    // running carries the mode it was sent with, not whatever the switch says
    // by the time that turn finishes — it is that mode that decides whether it
    // goes into the running turn or waits for it to end. Code sends no `mode`
    // at all — the body stays exactly the `{ text }` it always was, and the
    // backend's own default is what makes that Code. Auto is sent as such and
    // decided by the backend when the message's turn starts, never guessed
    // here. The text itself is never touched: what the agent is told about a
    // Talk turn is the backend's to add.
    const body = turnMode === 'code' ? { text: value } : { text: value, mode: turnMode }
    // `mutateAsync` and a catch, not `mutate`'s per-call `onError`: a held
    // send can land after this page unmounted, and per-call callbacks only
    // fire for a mounted observer — its failure would vanish.
    const deliver = () =>
      send.mutateAsync({ path: { id: sessionId }, body }).catch((e: unknown) => {
        if (!mounted.current) {
          toast.add({
            title: t('sessions.sendFailed'),
            description: apiErrorMessage(e, ''),
            type: 'error',
          })
          return
        }
        // Hand the text back rather than losing it, but only into a box still
        // empty: by now the next prompt may already be part-typed, and
        // restoring over that would repeat the bug this replaced.
        draft.setText((current) => (current === '' ? value : current))
        setError(apiErrorMessage(e, t('sessions.sendFailed')))
      })
    if (!uploads.uploads.some((u) => u.status === 'uploading')) {
      void deliver()
      return
    }
    // Something is still being attached: the message waits for it to land, so
    // it goes out once the file is in the session and the agent is told about
    // the file in front of this very message — "here it is" and the file
    // arrive together. Waits for the attach to end however it ends: a failed
    // or cancelled one is simply not there to name.
    setHeldForAttaches((n) => n + 1)
    void attachesSettled(sessionId).then(() => {
      if (mounted.current) setHeldForAttaches((n) => Math.max(n - 1, 0))
      return deliver()
    })
  }

  // "Run as Code" under a message Auto ran as Talk: the same text, sent again
  // the way the composer sends one, with the mode that lets the agent change
  // things. A stable function because `Transcript` is memoised and would
  // otherwise re-render on every keystroke in the composer — `send.mutate` is
  // stable. Nothing is written to the draft and nothing needs handing back on
  // failure: the text is still in the transcript, so a failed send only shows
  // the same error line the composer's does.
  const sendMessage = send.mutate
  const runAsCode = useCallback(
    (text: string) => {
      setError(null)
      pinned.current = true
      sendMessage(
        { path: { id: sessionId }, body: { text, mode: 'code' } },
        { onError: (e) => setError(apiErrorMessage(e, t('sessions.sendFailed'))) },
      )
    },
    [sendMessage, sessionId, t],
  )

  // Full-bleed route (see root-layout.tsx's `isFullBleedPath`): the shell
  // hands this page zero padding of its own, so every render path — not just
  // the loaded one below — has to supply the `p-4 lg:p-6` an ordinary page
  // gets for free, or its content sits flush against the panel's edges.
  if (session.isPending) {
    return (
      <div className="p-4 lg:p-6">
        <Loading label={t('common.loading')} block />
      </div>
    )
  }
  if (session.isError || !session.data) {
    return (
      <div className="p-4 lg:p-6">
        <Alert variant="destructive">
          <OctagonXIcon />
          {/* The backend's own error text, not ours to shorten. */}
          <AlertDescription className="wrap-anywhere">
            {apiErrorMessage(session.error, t('sessions.loadFailed'))}
          </AlertDescription>
        </Alert>
      </div>
    )
  }

  const data = session.data
  const title = data.title ?? t('sessions.untitled', { id: data.id.slice(0, 8) })

  // The header's details popover: set-once configuration, not live status —
  // orchestrator/branch/worktree only ever appear when the session actually
  // has one; created and cost are always shown (cost including $0.0000, the
  // same formatting the header used to render inline).
  const detailItems: DefinitionItem[] = [
    ...(data.orchestrator
      ? [
          {
            id: 'orchestrator',
            term: t('sessions.meta.orchestrator'),
            description: data.orchestrator,
          },
        ]
      : []),
    ...(data.branch
      ? [
          {
            id: 'branch',
            term: t('sessions.meta.branch'),
            description: <Code>{data.branch}</Code>,
          },
        ]
      : []),
    // The list view no longer shows either of these (SessionsTable has no
    // room for them), so the popover is now the only place they surface.
    ...(data.baseBranch
      ? [
          {
            id: 'baseBranch',
            term: t('sessions.meta.baseBranch'),
            description: <Code>{data.baseBranch}</Code>,
          },
        ]
      : []),
    ...(data.baseSha
      ? [
          {
            id: 'baseSha',
            // Convention, not this session's choice: 7 characters is what git
            // itself abbreviates a sha to. The copy is the full sha, which
            // stays unambiguous however large the repository grows.
            term: t('sessions.meta.baseSha'),
            description: <Code copyValue={data.baseSha}>{data.baseSha.slice(0, 7)}</Code>,
          },
        ]
      : []),
    // Only an isolated session has a worktree of its own — the same gate the
    // Docker/Editor links above use.
    ...(data.isolated && data.worktreePath
      ? [
          {
            id: 'worktree',
            term: t('sessions.detailsFields.worktree'),
            description: <Code wrap>{data.worktreePath}</Code>,
          },
        ]
      : []),
    {
      id: 'created',
      term: t('sessions.detailsFields.created'),
      description: formatDateTime(data.createdAt, i18n.resolvedLanguage),
    },
    {
      id: 'cost',
      term: t('sessions.detailsFields.cost'),
      description: `$${data.totalCostUsd.toFixed(4)}`,
    },
  ]

  // What sending now would do, said when you are about to type rather than when
  // you glance at the title (that's why it moved out of the header). A message
  // sent mid-turn goes into the running turn — unless it asks for a different
  // mode, in which case it waits for that turn to end — so the answer depends
  // on the switch beside the text box as well as on the session. Then how many
  // messages are already waiting behind the turn, which since steering are only
  // the ones of a different mode.
  const queueLine = [
    heldForAttaches > 0 && t('sessions.steering.waitingForAttaches'),
    busy && t(BUSY_NOTE_KEY[busyNote(turnMode, runningMode)]),
    data.pendingPrompts > 0 && t('sessions.pendingPrompts', { count: data.pendingPrompts }),
  ]
    .filter(Boolean)
    .join(' · ')

  const onDeleteConfirm = () => {
    remove.mutate(
      { path: { id: sessionId } },
      {
        onSuccess: () => {
          // `navigate()` is async — TanStack Router has not yet swapped the
          // route match, so this component and its `useSession`/
          // `useSessionMessages` observers are still mounted and still
          // subscribed the instant this callback runs. Removing the queries
          // now, rather than after the navigation settles, would notify
          // those still-live observers that their query is gone, and an
          // active observer with nothing left in the cache refetches
          // immediately — a request that 404s against a session that no
          // longer exists. Not merely invalidating either: once this page
          // *is* unmounted, removing (rather than leaving invalidated data
          // sitting there) is what keeps a later revisit from refetching a
          // session id that no longer exists. `void`, not `await`, so this
          // does not delay `onSettled` below — the confirm dialog closes as
          // soon as the mutation itself settles, not once navigation has
          // too.
          void navigate({
            to: '/projects/$projectId/sessions',
            params: { projectId: data.projectId },
          }).then(() => {
            queryClient.removeQueries({
              queryKey: getApiSessionsIdQueryKey({ path: { id: sessionId } }),
            })
            queryClient.removeQueries({ queryKey: sessionMessagesKey(sessionId) })
          })
        },
        onError: (e) =>
          toast.add({ type: 'error', title: apiErrorMessage(e, t('sessions.deleteFailed')) }),
        onSettled: () => setConfirmDelete(false),
      },
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-4 lg:p-6">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b pb-2">
        <StatusBadge tone={STATUS_TONE[data.status]}>
          {t(`sessions.status.${data.status}`)}
        </StatusBadge>
        {/* Keyed on the session: this page is not remounted between sessions
            (see the session-switch reset above), so an edit left open on one
            would otherwise carry its typed value onto the next. */}
        <SessionTitle key={data.id} session={data} />
        {/* `max-w-full flex-wrap`: with Compact session beside Docker and Editor
            an isolated session's actions no longer fit a phone's width on one
            line, and a `shrink-0` group that cannot wrap just overflows. */}
        <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
          {/* Only sessions handed off from an idea have anywhere to link back
              to; a session created directly has no `ideaId` and shows nothing
              here. Placed ahead of the details popover and the menu so
              navigation reads to the left of the informational and overflow
              actions. Styled through `buttonVariants` rather than
              `Button render={<Link/>}` — see the track's own rule on
              link-as-button. */}
          {data.ideaId && (
            <Link
              to="/projects/$projectId/ideas/$ideaId"
              params={{ projectId: data.projectId, ideaId: data.ideaId }}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
            >
              {t('sessions.backToIdea')}
            </Link>
          )}
          {/* Only an isolated session has a worktree of its own to run docker
              against — a shared-checkout session has none, and the backend
              400s on it (features/docker/scope.ts) — so the link is never
              offered for one at all. The trigger stays a `Link` styled
              through `buttonVariants`, not `Button render={<a/>}` — see the
              track's own rule on link-as-button — so `TooltipTrigger` wraps
              it via its own `render`, the same composition `PopoverTrigger`
              uses for the details button below. */}
          {data.isolated && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Link
                    to="/projects/$projectId/sessions/$sessionId/docker"
                    params={{ projectId: data.projectId, sessionId: data.id }}
                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  />
                }
              >
                {t('sessions.docker')}
              </TooltipTrigger>
              <TooltipContent>{t('sessions.dockerTooltip')}</TooltipContent>
            </Tooltip>
          )}
          {/* Same gate as Docker above, for the same reason: a code-server
              container runs against this session's own worktree
              (features/editor/service.ts resolves scope the same way
              features/docker/scope.ts does), which a shared-checkout session
              does not have.

              A real anchor via `target`, not a click handler that calls
              `window.open`: the latter needs a popup blocker's blessing and
              drops modifier clicks (middle-click, cmd/ctrl-click) on the
              floor, where a plain `<a target="_blank">` — which is all
              `Link` renders once `target` is set — never needs permission
              and honours them for free. The editor launcher this opens
              (features/editor/components/editor-launcher.tsx) renders with
              no app shell around it at all, which is also why it has to be a
              *new* tab rather than an in-app navigation: this tab's own
              workspace state must stay exactly as the reader left it. */}
          {data.isolated && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Link
                    to="/projects/$projectId/sessions/$sessionId/editor"
                    params={{ projectId: data.projectId, sessionId: data.id }}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={buttonVariants({ variant: 'outline', size: 'sm' })}
                  />
                }
              >
                {t('sessions.editor')}
              </TooltipTrigger>
              <TooltipContent>{t('sessions.editorTooltip')}</TooltipContent>
            </Tooltip>
          )}
          {/* Always offered, not just once the cost banner below shows up: the
              banner only suggests this sooner than an operator would think to,
              and drives the same hook state as this button. */}
          <CompactSessionButton
            label={t('sessions.compact.action')}
            hint={t('sessions.compact.actionTooltip')}
            busy={busy}
            inFlight={compact.inFlight}
            onClick={compact.start}
          />
          {/* The session's files, beside the details button: not there while it
              has none. */}
          <UsedPanelToggle panel={usedPanel} />
          {/* Orchestrator/branch/worktree/cost live here now, not in the
              header row itself — set-once configuration nobody needs to see
              at a glance the way the status badge does. */}
          <Popover>
            <PopoverTrigger
              aria-label={t('sessions.details')}
              render={<Button variant="ghost" size="icon-sm" />}
            >
              <InfoIcon />
            </PopoverTrigger>
            <PopoverContent align="end">
              <PopoverHeader>
                <PopoverTitle>{t('sessions.details')}</PopoverTitle>
              </PopoverHeader>
              <DefinitionList layout="stacked" items={detailItems} />
              {/* The one case this field exists for: the worktree could not
                  be refreshed before the session started, so it may be
                  behind. The list view no longer has anywhere to show it —
                  this popover is now the only place it surfaces. */}
              {data.baseNote && (
                <Alert role="status" className="mt-3">
                  <AlertDescription>{data.baseNote}</AlertDescription>
                </Alert>
              )}
            </PopoverContent>
          </Popover>
          <ActionsMenu
            label={t('sessions.actionsFor', { name: title })}
            actions={[
              {
                id: 'export',
                label: t('sessions.export'),
                onSelect: () => {
                  // A programmatic anchor click, not a fetch/blob: no
                  // object-URL lifecycle to leak, and `download` keeps this a
                  // save rather than a navigation regardless of whether the
                  // response sets Content-Disposition.
                  const a = document.createElement('a')
                  a.href = `/api/sessions/${sessionId}/export`
                  a.download = ''
                  a.click()
                },
              },
              // Same isolated-only gate as the Editor link above: a
              // shared-checkout session has no editor container to stop.
              // Lives in the overflow menu, not beside the link, because
              // stopping is the rare path — the container idles itself out
              // on its own, and the common way to end a session is just to
              // close its tab. No polling here afterwards: `stop` is
              // idempotent (features/editor's own contract), so there is
              // nothing this page needs to keep watching for.
              ...(data.isolated
                ? [
                    {
                      id: 'stop-editor',
                      label: t('sessions.stopEditor'),
                      disabled: stopEditor.isPending,
                      onSelect: () => {
                        stopEditor.mutate(
                          { path: { id: data.projectId, sessionId: data.id } },
                          {
                            onSuccess: () =>
                              toast.add({ title: t('sessions.editorStopped'), type: 'success' }),
                            onError: (e) =>
                              toast.add({
                                title: apiErrorMessage(e, t('editor.errors.stopFailed')),
                                type: 'error',
                              }),
                          },
                        )
                      },
                    },
                  ]
                : []),
              {
                id: 'delete',
                label: t('common.delete'),
                destructive: true,
                onSelect: () => setConfirmDelete(true),
              },
            ]}
          />
        </div>
      </header>

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={t('sessions.deleteTitle')}
        description={t('sessions.deleteConfirm')}
        busy={remove.isPending}
        onConfirm={onDeleteConfirm}
      />

      {data.lastError && (
        <Alert variant="destructive" className="shrink-0">
          <OctagonXIcon />
          <AlertDescription className="wrap-anywhere">{data.lastError}</AlertDescription>
        </Alert>
      )}

      {shouldSuggestCompaction(data.totalCostUsd) && (
        <CompactSuggestion
          totalCostUsd={data.totalCostUsd}
          busy={busy}
          inFlight={compact.inFlight}
          onCompact={compact.start}
        />
      )}

      {/* The history and, beside it on a wide screen, the files the session
          uses. A row, so the history scrolls on its own and the panel scrolls on
          its own; the composer stays full width below. `UsedInSession` renders
          nothing here on a narrow screen — its list is a drawer there. */}
      <div className="flex min-h-0 flex-1 gap-3">
        <div
          // `overflow-y-auto` forces the x-axis to compute `auto` too, so any
          // residual overflow we haven't caught elsewhere would otherwise let
          // the whole history pan sideways rather than wrap; `overflow-x-hidden`
          // is a guard clipping that instead. `min-w-0` because a flex item will
          // not shrink below its content, and the history has the panel to make
          // room for.
          className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain pr-1"
          ref={scroller}
          onScroll={onScroll}
          onTouchStart={onTouchStart}
          onTouchEnd={onTouchEnd}
          onTouchCancel={onTouchCancel}
        >
          {messages.isPending ? (
            <Loading label={t('common.loading')} block />
          ) : messages.isError ? (
            // Distinct from an empty transcript: a rejected initial page (the
            // boundary validator in use-sessions.ts rejecting a malformed
            // envelope, or any other failure) must not render as though the
            // session simply has nothing in it yet.
            <Alert variant="destructive">
              <OctagonXIcon />
              <AlertDescription className="wrap-anywhere">
                {apiErrorMessage(messages.error, t('sessions.transcript.loadFailed'))}
              </AlertDescription>
            </Alert>
          ) : (
            <div className={messages.messages.length === 0 ? 'flex h-full flex-col' : undefined}>
              {messages.hasPreviousPage && (
                <>
                  <div ref={setSentinelNode} className="h-0" />
                  <div className="flex flex-col items-center gap-2 pb-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => requestOlder(false)}
                      disabled={messages.isLoadingOlder}
                    >
                      {messages.isLoadingOlder && (
                        <Spinner data-icon="inline-start" aria-hidden="true" />
                      )}
                      {messages.isLoadingOlder
                        ? t('sessions.transcript.loadingOlder')
                        : t('sessions.transcript.loadOlder')}
                    </Button>
                    {messages.isLoadOlderError && (
                      <Alert variant="destructive">
                        <OctagonXIcon />
                        <AlertDescription>
                          {t('sessions.transcript.loadOlderFailed')}
                        </AlertDescription>
                      </Alert>
                    )}
                  </div>
                </>
              )}
              <Transcript
                messages={messages.messages}
                turns={messages.turns}
                sessionStatus={data.status}
                workingDir={data.workingDir}
                sessionId={sessionId}
                projectId={data.projectId}
                onLoadOlder={messages.hasPreviousPage ? loadEarlierSteps : undefined}
                loadingOlder={messages.isLoadingOlder}
                // Only once the turn is over: while it is queued or running the
                // message is still pending or being worked on as Talk.
                onRunAsCode={busy ? undefined : runAsCode}
                runAsCodeDisabled={send.isPending}
                jiraActions={jiraActions.data}
              />
            </div>
          )}
        </div>
        <UsedInSession
          sessionId={sessionId}
          panel={usedPanel}
          onCancel={uploads.cancel}
          onDismiss={uploads.dismiss}
        />
      </div>

      <Composer
        value={draft.text}
        onChange={draft.setText}
        onSubmit={submit}
        mode={composerMode}
        onModeChange={setComposerMode}
        turnMode={turnMode}
        onTurnModeChange={setTurnMode}
        sending={send.isPending || heldForAttaches > 0}
        canSend={!send.isPending && draft.text.trim().length > 0}
        canStop={busy}
        stopping={interrupt.isPending}
        onStop={() =>
          interrupt.mutate(
            { path: { id: sessionId } },
            {
              onError: (e) =>
                toast.add({ title: apiErrorMessage(e, t('sessions.stopFailed')), type: 'error' }),
            },
          )
        }
        queueLine={queueLine}
        error={error}
        attachments={{
          usage: files.data?.usage,
          onAttach: uploads.attach,
          attachedJiraKeys,
          jira: projectJira.data?.connectionId
            ? { projectId: data.projectId, onAttach: uploads.attachJira }
            : undefined,
        }}
      />
    </div>
  )
}
