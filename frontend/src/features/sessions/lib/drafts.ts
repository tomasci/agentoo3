/**
 * One session's unsent composer text, kept in localStorage so it survives a
 * reload as well as navigating away and back.
 *
 * Only the text lives here. The attachments waiting for the next message are
 * the server's to say — every session file carries `waiting`, and the tray
 * (`hooks/use-session-files.ts`) is built from that list — because a file is
 * session-wide: whatever is waiting goes with the next message sent from
 * anywhere, a Telegram topic included, so a copy of its id in this browser
 * could only ever be out of date. An older build stored `fileIds` next to the
 * text; those records are still read (the text is kept) and the field is
 * ignored, and the next write of the session's text replaces the record.
 *
 * Still a patch-merging `updateDraft` rather than a bare setter, so a future
 * field has the place to be added without one writer clobbering another.
 */
export interface SessionDraft {
  text: string
}

function emptyDraft(): SessionDraft {
  return { text: '' }
}

function draftKey(sessionId: string): string {
  return `agentoo:draft:${sessionId}`
}

/**
 * localStorage outlives this build of the app and can be edited by hand, so a
 * read that throws — bad JSON, storage unavailable — or a value that isn't
 * this exact shape both come back as "no draft" rather than throwing out of a
 * render, the same defensive read `shared/store/tabs.ts` does for the tab row.
 * Anything beyond `text` (an old build's `fileIds`) is dropped, not validated.
 */
export function readDraft(sessionId: string): SessionDraft {
  try {
    const raw = localStorage.getItem(draftKey(sessionId))
    if (raw === null) return emptyDraft()
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return emptyDraft()
    const { text } = parsed as Partial<SessionDraft>
    return typeof text === 'string' ? { text } : emptyDraft()
  } catch {
    return emptyDraft()
  }
}

/** Removes the key entirely once there is nothing left worth restoring, so an
 *  installation that opens a great many sessions over its lifetime never
 *  accumulates empty entries for ones the reader has since cleared or sent. */
function writeDraft(sessionId: string, draft: SessionDraft): void {
  try {
    if (draft.text === '') {
      localStorage.removeItem(draftKey(sessionId))
      return
    }
    localStorage.setItem(draftKey(sessionId), JSON.stringify(draft))
  } catch {
    // Storage unavailable or full: the draft still works for this tab, it
    // just will not be there to read back after a reload.
  }
}

type Listener = () => void
const listeners = new Map<string, Set<Listener>>()

function notify(sessionId: string): void {
  for (const listener of listeners.get(sessionId) ?? []) listener()
}

/**
 * Notified after every `updateDraft` for this session.
 * `hooks/use-session-draft.ts`'s `useSessionDraft` is the one subscriber today
 * (through `useSyncExternalStore`).
 */
export function subscribeDraft(sessionId: string, listener: Listener): () => void {
  let set = listeners.get(sessionId)
  if (!set) {
    set = new Set()
    listeners.set(sessionId, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0) listeners.delete(sessionId)
  }
}

/**
 * The one place anything writes a session's draft: reads the current stored
 * value, merges `patch` over it, and writes the result — so a write always
 * starts from what is stored *now*, never from a snapshot that might already
 * be stale by the time it runs.
 */
export function updateDraft(sessionId: string, patch: Partial<SessionDraft>): SessionDraft {
  const next = { ...readDraft(sessionId), ...patch }
  writeDraft(sessionId, next)
  notify(sessionId)
  return next
}
