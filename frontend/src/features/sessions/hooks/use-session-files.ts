import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { atom, type PrimitiveAtom, useAtomValue, useStore } from 'jotai'
import { useCallback, useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { JiraOrigin } from '@/features/jira'
import { attachSessionJiraIssue } from '@/shared/api/generated/clients/attachSessionJiraIssue'
import { deleteApiSessionsIdFilesFileid } from '@/shared/api/generated/clients/deleteApiSessionsIdFilesFileid'
import { postApiSessionsIdFiles } from '@/shared/api/generated/clients/postApiSessionsIdFiles'
import { deleteApiSessionsIdFilesFileidMutationOptions } from '@/shared/api/generated/hooks/useDeleteApiSessionsIdFilesFileid'
import {
  getApiSessionsIdFilesQueryKey,
  getApiSessionsIdFilesQueryOptions,
} from '@/shared/api/generated/hooks/useGetApiSessionsIdFiles'
import type { GetApiSessionsIdFilesStatus200 } from '@/shared/api/generated/types/GetApiSessionsIdFiles'
import { toast } from '@/shared/components'
import { logger } from '@/shared/lib/logger'
import { doneFileId, isWaiting, mergeTray, rehydratedFileId } from '../lib/tray'

// The 200 response is `{ files, usage }` — a session file, and its usage
// against the session's own limits, are each the element/field type.
export type SessionFile = GetApiSessionsIdFilesStatus200['files'][number]
export type SessionFilesUsage = GetApiSessionsIdFilesStatus200['usage']

export function useSessionFiles(sessionId: string) {
  return useQuery(getApiSessionsIdFilesQueryOptions({ path: { id: sessionId } }))
}

function useInvalidateSessionFiles(sessionId: string) {
  const queryClient = useQueryClient()
  return () =>
    queryClient.invalidateQueries({
      queryKey: getApiSessionsIdFilesQueryKey({ path: { id: sessionId } }),
    })
}

export function useDeleteSessionFile(sessionId: string) {
  const invalidate = useInvalidateSessionFiles(sessionId)
  return useMutation({
    ...deleteApiSessionsIdFilesFileidMutationOptions(),
    onSuccess: () => invalidate(),
  })
}

export type AttachmentUploadStatus = 'uploading' | 'done' | 'error'

export interface AttachmentUpload {
  /** Client-side only, until the server assigns a real file id on success. */
  id: string
  /**
   * The real `File`, present for an upload started in *this* browser tab —
   * in flight, just finished, or failed. Absent for a tile built from a server
   * file this tab never uploaded (one attached from another device, the
   * Telegram task picker, or an earlier visit — see `mergeTray` in
   * lib/tray.ts): there is no `File` to hold, only the server file itself.
   * `name`/`size`/`mimeType` are filled in either way — from the `File` on
   * attach, from the `SessionFile` otherwise — so a tile never has to branch on
   * which one it came from to render its title, its description or its media
   * type.
   */
  file?: File
  name: string
  size: number
  mimeType: string
  /** 0-100. Stays 0 for a rejection the pre-check below caught before ever
   * opening a connection. */
  progress: number
  status: AttachmentUploadStatus
  /** Set when `status === 'error'`. `true` for the cheap client-side size
   * pre-check (see `attach` below); an `unknown` — an axios error, most of
   * the time — for anything the server itself rejected, read through
   * `apiErrorMessage` at render time rather than formatted here, the same
   * division of labour `session-page.tsx`'s own `send` mutation uses. */
  error?: unknown
  precheckFailed?: boolean
  /**
   * Set on a Jira task attached from the picker, from the moment it is asked
   * for — before the server has said anything about it, so the tile can show
   * which task is being saved. A task is a session file like any other (it
   * goes through the same tray and the same send), so this is the only thing
   * that marks the tile as one until `serverFile.origin` takes over. A tile
   * built from a server file has no `jiraKey`, only the origin — which is why
   * readers go through `jiraKeyOf`/`jiraOriginOf` below.
   */
  jiraKey?: string
  serverFile?: SessionFile
}

/** The Jira task a tray tile stands for — still being saved, failed, or saved
 * — or `null` for an ordinary file. */
export function jiraKeyOf(upload: AttachmentUpload): string | null {
  return upload.jiraKey ?? jiraOriginOf(upload)?.key ?? null
}

/** What a saved task tile's file says about its task, or `null` for anything
 * else (including a task still being saved, which has no file yet). */
export function jiraOriginOf(upload: AttachmentUpload): JiraOrigin | null {
  const origin = upload.serverFile?.origin
  return origin?.kind === 'jira' ? origin : null
}

let nextUploadId = 0

/**
 * This tab's own tiles, one tray per session, keyed by session id rather than
 * owned by whichever component happens to be mounted — a session's own page
 * opens and closes as the reader moves around the workspace (see the tab row,
 * `app/tab-bar.tsx`), and an upload that was still in flight, or a file already
 * sitting done in the tray, has to still be there — and to keep uploading in
 * the background — when they come back to it. One atom per session id, created
 * lazily the first time a session's tray is touched and kept alive for as long
 * as this tab stays open (nothing here ever removes an entry; an installation
 * runs long enough sessions to want that, but not so many distinct ones in one
 * browser tab's lifetime that a few empty arrays are worth the bookkeeping to
 * reclaim). A hand-rolled cache rather than jotai/utils' own `atomFamily`,
 * which is the obvious reach for exactly this — but is deprecated in the
 * version pinned here, in favour of a separate package this project has no
 * other reason to add.
 *
 * In-memory only, deliberately, and not the whole tray: what shows in the
 * composer is these tiles *merged with* the server's list of files waiting for
 * the next message (`mergeTray`, lib/tray.ts). These are only the part the
 * server cannot know — an upload still in flight, a failure, the `File` of one
 * that finished — so a reload loses nothing that mattered: the finished files
 * come back from the server.
 */
const sessionTrays = new Map<string, PrimitiveAtom<AttachmentUpload[]>>()

function sessionTrayAtom(sessionId: string): PrimitiveAtom<AttachmentUpload[]> {
  let trayAtom = sessionTrays.get(sessionId)
  if (!trayAtom) {
    trayAtom = atom<AttachmentUpload[]>([])
    sessionTrays.set(sessionId, trayAtom)
  }
  return trayAtom
}

/**
 * Server file ids this tab has just sent or removed and so must not show, until
 * the files list agrees. Without it a chip would linger — or, worse, come back
 * from the list's cached copy — for the round trip between "the send / delete
 * succeeded" and "the refetch says so". Forgotten once a settled list no longer
 * has the file waiting (see the effect in `useAttachmentUploads`). Per session
 * and in memory, like the tray above.
 */
const sessionHidden = new Map<string, PrimitiveAtom<ReadonlySet<string>>>()

function sessionHiddenAtom(sessionId: string): PrimitiveAtom<ReadonlySet<string>> {
  let hiddenAtom = sessionHidden.get(sessionId)
  if (!hiddenAtom) {
    hiddenAtom = atom<ReadonlySet<string>>(new Set<string>())
    sessionHidden.set(sessionId, hiddenAtom)
  }
  return hiddenAtom
}

/**
 * Every upload's `AbortController`, by upload id rather than by session:
 * `nextUploadId` is a single counter for the whole tab, so ids never collide
 * across sessions, and nothing here needs the session id at all to find the
 * right one to abort. Module-level for the same reason the tray above is an
 * atom rather than component state: cancelling has to reach an upload that
 * may have been started by a `session-page.tsx` instance that has since
 * unmounted.
 */
const controllers = new Map<string, AbortController>()

/**
 * Tray ids of Jira tasks the reader took back out while their save was still
 * in flight. A task has no upload to abort — the request is the server's own
 * fetch from Jira and a write, and dropping the connection does not stop it —
 * so the chip goes at once and the request is left to finish; what it saved is
 * then deleted again (see `attachJira`), because a file left in the session
 * would ride along with the next message that nobody asked to send it with.
 */
const discardedTasks = new Set<string>()

/**
 * Owns every in-flight and just-finished upload for one session's composer —
 * and answers what the tray shows: starts each upload the moment a file is
 * attached, tracks its own progress and lets it be cancelled mid-flight — none
 * of which the generated mutation hook can do (`usePostApiSessionsIdFiles` has
 * no `onUploadProgress` or `AbortSignal` of its own), so this calls the
 * generated *client* function directly instead and manages the per-file
 * bookkeeping here rather than in the composer component, matching every other
 * feature hook's job of owning policy the component should not have to
 * reimplement.
 *
 * `uploads` is what the composer renders: this tab's own tiles merged with the
 * server's list of files waiting for the next message — see `mergeTray`
 * (lib/tray.ts) for the rules. The server is the source of truth for what is
 * waiting, because a file is session-wide: a task attached from the phone shows
 * up here, and one sent from a Telegram topic leaves here. The list is the same
 * query the session page's composer usage line reads (`useSessionFiles`), which
 * react-query dedupes to one cache entry and one request, and the session's
 * event stream refetches it whenever the waiting set changes.
 *
 * The local tiles live in `sessionTrayAtom`, above, not in this hook's own
 * state: every write goes to the store this component instance actually
 * renders under (`useStore()`, not `jotai`'s process-wide default store) so
 * that a network callback landing after `session-page.tsx` has unmounted — the
 * reader closed the tab, or navigated to another session, mid-upload — still
 * reaches the tray the next visit will read, rather than updating a `useState`
 * nothing is listening to any more. Capturing the *ambient* store rather than
 * reaching for the global one is also what lets a test mount this under its
 * own `<Provider>` and see a tray no other test's mount can see.
 */
export function useAttachmentUploads(sessionId: string) {
  const { t } = useTranslation()
  const store = useStore()
  const trayAtom = sessionTrayAtom(sessionId)
  const hiddenAtom = sessionHiddenAtom(sessionId)
  const local = useAtomValue(trayAtom, { store })
  const hidden = useAtomValue(hiddenAtom, { store })
  const invalidate = useInvalidateSessionFiles(sessionId)
  const files = useSessionFiles(sessionId)

  const filesList = files.data?.files
  // A list that is the last word: loaded, not being read again, not failed. A
  // tile's file missing from anything less is not yet evidence that it is gone
  // — see `mergeTray`.
  const settled = files.data !== undefined && !files.isFetching && !files.isError

  const uploads = useMemo(
    () => mergeTray({ local, files: filesList, settled, hidden }),
    [local, filesList, settled, hidden],
  )

  // Housekeeping once the server has spoken: forget the local tiles whose file
  // is no longer waiting (they are hidden from the tray already, but each holds
  // a `File`) and the hidden ids the list has caught up with. Only ever from a
  // settled list, for the same reason as in `mergeTray`.
  useEffect(() => {
    if (!settled || !filesList) return
    const waiting = new Set(filesList.filter(isWaiting).map((file) => file.id))
    store.set(trayAtom, (prev) => {
      const next = prev.filter((u) => {
        const fileId = doneFileId(u)
        return fileId === undefined || waiting.has(fileId)
      })
      return next.length === prev.length ? prev : next
    })
    store.set(hiddenAtom, (prev) => {
      const next = new Set([...prev].filter((id) => waiting.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [settled, filesList, store, trayAtom, hiddenAtom])

  const write = useCallback(
    (updater: (prev: AttachmentUpload[]) => AttachmentUpload[]) => store.set(trayAtom, updater),
    [store, trayAtom],
  )

  const hide = useCallback(
    (fileIds: string[]) => store.set(hiddenAtom, (prev) => new Set([...prev, ...fileIds])),
    [store, hiddenAtom],
  )

  const patchProgress = useCallback(
    (id: string, progress: number) => {
      store.set(trayAtom, (prev) => prev.map((u) => (u.id === id ? { ...u, progress } : u)))
    },
    [store, trayAtom],
  )

  /**
   * `budget`, when given, is the session's own usage from the last successful
   * list fetch — real data, not a guessed limit. It only ever catches a file
   * that would *obviously* bust the session's byte quota; the per-file size
   * ceiling and the allowed-type allowlist are enforced authoritatively by
   * the server and never duplicated here — no client-side copy of a server
   * rule beyond a cheap pre-check that only ever saves a doomed upload the
   * round trip it was going to fail anyway.
   */
  const attach = useCallback(
    (files: File[], budget?: SessionFilesUsage) => {
      for (const file of files) {
        const id = `upload-${nextUploadId++}`
        const base = { id, file, name: file.name, size: file.size, mimeType: file.type }

        if (budget && budget.sizeBytes + file.size > budget.maxSessionBytes) {
          write((prev) => [
            ...prev,
            { ...base, progress: 0, status: 'error', precheckFailed: true },
          ])
          continue
        }

        const controller = new AbortController()
        controllers.set(id, controller)
        write((prev) => [...prev, { ...base, progress: 0, status: 'uploading' }])

        postApiSessionsIdFiles({
          path: { id: sessionId },
          body: { file },
          signal: controller.signal,
          throwOnError: true,
          options: {
            onUploadProgress: (event) => {
              const total = event.total
              patchProgress(id, total ? Math.round((event.loaded / total) * 100) : 0)
            },
          },
        })
          .then(({ data }) => {
            write((prev) =>
              prev.map((u) =>
                u.id === id ? { ...u, status: 'done', progress: 100, serverFile: data } : u,
              ),
            )
            void invalidate()
          })
          .catch((error) => {
            // Aborted by `cancel` below, not a real failure — drop the chip
            // rather than show an error for something the user asked to stop.
            if (controller.signal.aborted) {
              write((prev) => prev.filter((u) => u.id !== id))
              return
            }
            write((prev) => prev.map((u) => (u.id === id ? { ...u, status: 'error', error } : u)))
          })
          .finally(() => controllers.delete(id))
      }
    },
    [sessionId, invalidate, write, patchProgress],
  )

  /**
   * Attaches Jira tasks by key — each one the server fetches from Jira, renders
   * to Markdown and stores as a session file, so what comes back is a
   * `SessionFile` (with an `origin` naming the task) and from there the tile is
   * an ordinary done upload: it sits in the tray until the message goes, is
   * linked to it, and is deleted if the reader removes it first.
   *
   * Every key gets its tile at once, in the same `uploading` state a file
   * being uploaded has — so `pendingCount` already counts it and send waits for
   * it with no rule of its own — and the requests run in parallel. Four ways a
   * request can end:
   *
   * - saved: the tile becomes `done` and holds the file;
   * - `alreadyInSession`: an identical copy already went with an earlier
   *   message, so the server added nothing and there is nothing to send — the
   *   tile goes and a toast says why;
   * - the same file id as a tile already in the tray (attaching a task twice
   *   returns the one pending copy): the second tile is dropped;
   * - failed: the tile becomes an error tile the reader can dismiss.
   *
   * A key already in the tray is skipped — the picker marks those rows, but a
   * second route in (a double click, a resend) should not make two tiles.
   */
  const attachJira = useCallback(
    (keys: string[]) => {
      for (const key of keys) {
        const inTray = store.get(trayAtom).some((u) => jiraKeyOf(u) === key && u.status !== 'error')
        if (inTray) continue

        const id = `upload-${nextUploadId++}`
        write((prev) => [
          ...prev,
          {
            id,
            name: key,
            size: 0,
            mimeType: 'text/markdown',
            progress: 0,
            status: 'uploading',
            jiraKey: key,
          },
        ])

        attachSessionJiraIssue({
          path: { id: sessionId },
          body: { key },
          throwOnError: true,
        })
          .then(({ data }) => {
            const cancelled = discardedTasks.delete(id)
            if (data.alreadyInSession) {
              write((prev) => prev.filter((u) => u.id !== id))
              if (!cancelled) {
                toast.add({ title: t('jira.chip.alreadyInSession', { key }), type: 'info' })
              }
              return
            }
            const file = data.file
            if (cancelled) {
              // Saved after the reader took the tile back. Gone again — unless
              // another tile holds this very file, which is theirs to keep.
              // That includes one still being saved for the same task: the
              // server answers a second request for a pending copy with the
              // first one's file, so taking the task back and picking it again
              // before the first answer lands must not delete what the second
              // is about to be handed.
              const heldElsewhere = store
                .get(trayAtom)
                .some(
                  (u) =>
                    u.serverFile?.id === file.id || (u.status === 'uploading' && u.jiraKey === key),
                )
              if (!heldElsewhere) {
                deleteApiSessionsIdFilesFileid({
                  path: { id: sessionId, fileId: file.id },
                  throwOnError: true,
                })
                  .then(() => invalidate())
                  .catch((error) =>
                    logger.warn(
                      `Could not remove the cancelled Jira task ${key}: ${String(error)}`,
                    ),
                  )
              }
              return
            }
            write((prev) =>
              prev.some((u) => u.id !== id && u.serverFile?.id === file.id)
                ? prev.filter((u) => u.id !== id)
                : prev.map((u) =>
                    u.id === id
                      ? {
                          ...u,
                          status: 'done',
                          progress: 100,
                          name: file.originalFilename,
                          size: file.sizeBytes,
                          mimeType: file.mimeType,
                          serverFile: file,
                        }
                      : u,
                  ),
            )
            void invalidate()
          })
          .catch((error) => {
            if (discardedTasks.delete(id)) return
            write((prev) => prev.map((u) => (u.id === id ? { ...u, status: 'error', error } : u)))
          })
      }
    },
    [sessionId, store, trayAtom, invalidate, write, t],
  )

  const cancel = useCallback(
    (id: string) => {
      const controller = controllers.get(id)
      if (controller) {
        controller.abort()
        return
      }
      // No upload to abort: a Jira task still being saved. See `discardedTasks`.
      const task = store.get(trayAtom).find((u) => u.id === id)
      if (task?.jiraKey && task.status === 'uploading') {
        discardedTasks.add(id)
        write((prev) => prev.filter((u) => u.id !== id))
      }
    },
    [store, trayAtom, write],
  )

  /**
   * Takes a tile out of the tray. Called for a failed one, and once the
   * server has deleted the file behind a finished or server-built one. The
   * file's id is hidden as well: until the list is read again its cached copy
   * would put the chip straight back.
   */
  const dismiss = useCallback(
    (id: string) => {
      const fileId =
        store.get(trayAtom).find((u) => u.id === id)?.serverFile?.id ?? rehydratedFileId(id)
      if (fileId) hide([fileId])
      write((prev) => prev.filter((u) => u.id !== id))
    },
    [store, trayAtom, hide, write],
  )

  /**
   * Hides these server file ids from the tray — called once the message that
   * takes them has been sent, so the chips go at once instead of after the
   * files list has been read again, and a resent prompt never re-offers files
   * that already belong to the one before it. They are forgotten as soon as the
   * list stops saying they are waiting, which the read this asks for (and the
   * session's own event stream) brings.
   */
  const clearSent = useCallback(
    (fileIds: string[]) => {
      if (fileIds.length === 0) return
      hide(fileIds)
      void invalidate()
    },
    [hide, invalidate],
  )

  const pendingCount = uploads.filter((u) => u.status === 'uploading').length

  return { uploads, attach, attachJira, cancel, dismiss, clearSent, pendingCount }
}
