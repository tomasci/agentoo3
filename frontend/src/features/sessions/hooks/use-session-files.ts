import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { atom, type PrimitiveAtom, useAtomValue, useStore } from 'jotai'
import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import type { JiraOrigin } from '@/features/jira'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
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

/**
 * Takes a file out of the session — the backend tells the agents it is gone.
 * The file leaves the cached list the moment the request succeeds instead of
 * after the read it asks for: until then the list would still show it, and a
 * row that stays for a round trip after its × was pressed reads as "that did
 * nothing".
 */
export function useDeleteSessionFile(sessionId: string) {
  const queryClient = useQueryClient()
  const invalidate = useInvalidateSessionFiles(sessionId)
  return useMutation({
    ...deleteApiSessionsIdFilesFileidMutationOptions(),
    onSuccess: (_data, { path }) => {
      queryClient.setQueryData<GetApiSessionsIdFilesStatus200>(
        getApiSessionsIdFilesQueryKey({ path: { id: sessionId } }),
        (list) => list && { ...list, files: list.files.filter((file) => file.id !== path.fileId) },
      )
      return invalidate()
    },
  })
}

export type AttachmentUploadStatus = 'uploading' | 'done' | 'error'

export interface AttachmentUpload {
  /** Client-side only, until the server assigns a real file id on success. */
  id: string
  /** The real `File`, for an upload started in this browser tab. */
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
   * for — before the server has said anything about it, so the panel can show
   * which task is being saved. A task is a session file like any other, so
   * this is the only thing that marks the entry as one until
   * `serverFile.origin` takes over.
   */
  jiraKey?: string
  /** What the server answered with, once it has stored the file. The entry
   * stays until the files list has been read again (see `settleDone`), so the
   * row does not blink out between "uploaded" and "listed". */
  serverFile?: SessionFile
}

/** The Jira task an upload entry stands for — still being saved, failed, or
 * saved — or `null` for an ordinary file. */
export function jiraKeyOf(upload: AttachmentUpload): string | null {
  return upload.jiraKey ?? jiraOriginOf(upload)?.key ?? null
}

/** What a saved task's file says about its task, or `null` for anything else
 * (including a task still being saved, which has no file yet). */
export function jiraOriginOf(upload: AttachmentUpload): JiraOrigin | null {
  const origin = upload.serverFile?.origin
  return origin?.kind === 'jira' ? origin : null
}

let nextUploadId = 0

/**
 * This tab's own uploads, one list per session, keyed by session id rather
 * than owned by whichever component happens to be mounted — a session's own
 * page opens and closes as the reader moves around the workspace (see the tab
 * row, `app/tab-bar.tsx`), and an upload that was still in flight has to still
 * be there — and to keep uploading in the background — when they come back to
 * it. One atom per session id, created lazily the first time a session is
 * touched and kept alive for as long as this tab stays open (nothing here ever
 * removes an entry; an installation runs long enough sessions to want that, but
 * not so many distinct ones in one browser tab's lifetime that a few empty
 * arrays are worth the bookkeeping to reclaim). A hand-rolled cache rather than
 * jotai/utils' own `atomFamily`, which is the obvious reach for exactly this —
 * but is deprecated in the version pinned here, in favour of a separate package
 * this project has no other reason to add.
 *
 * In-memory only, deliberately: what the session's panel shows is these
 * entries *merged with* the server's list of the session's files
 * (`usedRows`, lib/used-files.ts). These are only the part the server cannot
 * know — an upload still in flight, a failure — so a reload loses nothing that
 * mattered: every file that finished comes back from the server.
 */
const sessionUploads = new Map<string, PrimitiveAtom<AttachmentUpload[]>>()

function sessionUploadsAtom(sessionId: string): PrimitiveAtom<AttachmentUpload[]> {
  let uploadsAtom = sessionUploads.get(sessionId)
  if (!uploadsAtom) {
    uploadsAtom = atom<AttachmentUpload[]>([])
    sessionUploads.set(sessionId, uploadsAtom)
  }
  return uploadsAtom
}

/**
 * Every upload's `AbortController`, by upload id rather than by session:
 * `nextUploadId` is a single counter for the whole tab, so ids never collide
 * across sessions, and nothing here needs the session id at all to find the
 * right one to abort. Module-level for the same reason the uploads above are
 * an atom rather than component state: cancelling has to reach an upload that
 * may have been started by a `session-page.tsx` instance that has since
 * unmounted.
 */
const controllers = new Map<string, AbortController>()

/**
 * Each session's attaches still under way — uploads and Jira saves — as
 * promises that settle, never reject, once they end, however they end. A
 * message sent while one is under way is held until they have all landed
 * (`attachesSettled`, used by session-page.tsx), so the message names the
 * files it was sent with: the agent is told about new files in front of the
 * next message that reaches it. Module-level for the reason `controllers` is:
 * the held send has to go out even if the page that held it has unmounted.
 */
const inFlight = new Map<string, Set<Promise<void>>>()

function track(sessionId: string, work: Promise<unknown>): void {
  const settled = work.then(
    () => undefined,
    () => undefined,
  )
  let pending = inFlight.get(sessionId)
  if (!pending) {
    pending = new Set()
    inFlight.set(sessionId, pending)
  }
  const set = pending
  set.add(settled)
  void settled.then(() => set.delete(settled))
}

/**
 * Resolves once nothing is being attached to the session — counting what is
 * attached while it waits, too: a file added after pressing Send but before
 * the earlier ones landed still goes with that message.
 */
export async function attachesSettled(sessionId: string): Promise<void> {
  for (;;) {
    const pending = [...(inFlight.get(sessionId) ?? [])]
    if (pending.length === 0) return
    await Promise.all(pending)
  }
}

/**
 * Ids of Jira tasks the reader took back out while their save was still in
 * flight. A task has no upload to abort — the request is the server's own
 * fetch from Jira and a write, and dropping the connection does not stop it —
 * so the row goes at once and the request is left to finish; what it saved is
 * then deleted again (see `attachJira`), because a task the reader cancelled
 * is not one they want the agent to be using.
 */
const discardedTasks = new Set<string>()

/**
 * Owns every in-flight and just-failed upload for one session — starts each
 * one the moment a file is attached, tracks its own progress and lets it be
 * cancelled mid-flight, none of which the generated mutation hook can do
 * (`usePostApiSessionsIdFiles` has no `onUploadProgress` or `AbortSignal` of
 * its own), so this calls the generated *client* function directly instead and
 * manages the per-file bookkeeping here rather than in a component, matching
 * every other feature hook's job of owning policy the component should not
 * have to reimplement.
 *
 * Attaching puts the file in the session straight away: there is no tray and
 * no "next message" to wait for, so a finished upload needs nothing from this
 * hook beyond showing it until the files list has caught up. Everything that
 * is not an upload in progress comes from that list (`useSessionFiles`), which
 * the session's event stream refetches whenever the set changes.
 *
 * The entries live in `sessionUploadsAtom`, above, not in this hook's own
 * state: every write goes to the store this component instance actually
 * renders under (`useStore()`, not `jotai`'s process-wide default store) so
 * that a network callback landing after `session-page.tsx` has unmounted — the
 * reader closed the tab, or navigated to another session, mid-upload — still
 * reaches the list the next visit will read, rather than updating a `useState`
 * nothing is listening to any more. Capturing the *ambient* store rather than
 * reaching for the global one is also what lets a test mount this under its
 * own `<Provider>` and see a list no other test's mount can see.
 */
export function useAttachmentUploads(sessionId: string) {
  const { t } = useTranslation()
  const store = useStore()
  const queryClient = useQueryClient()
  const uploadsAtom = sessionUploadsAtom(sessionId)
  const uploads = useAtomValue(uploadsAtom, { store })
  const invalidate = useInvalidateSessionFiles(sessionId)

  const write = useCallback(
    (updater: (prev: AttachmentUpload[]) => AttachmentUpload[]) => store.set(uploadsAtom, updater),
    [store, uploadsAtom],
  )

  const patchProgress = useCallback(
    (id: string, progress: number) => {
      store.set(uploadsAtom, (prev) => prev.map((u) => (u.id === id ? { ...u, progress } : u)))
    },
    [store, uploadsAtom],
  )

  /**
   * A finished entry goes once the files list has been read again, whatever
   * that read says about the file — the list is the server's word, and an
   * entry that outlived it could show a file someone has since removed. Read
   * for inactive queries too (`refetchType: 'all'`): the reader may have left
   * the page while this was uploading, and the list is not observed then. Kept
   * when the read failed, since "uploaded, and the list cannot say" is then
   * all there is to show.
   */
  const settleDone = useCallback(
    (id: string) => {
      const queryKey = getApiSessionsIdFilesQueryKey({ path: { id: sessionId } })
      void queryClient.invalidateQueries({ queryKey, refetchType: 'all' }).then(() => {
        if (queryClient.getQueryState(queryKey)?.status === 'error') return
        write((prev) => prev.filter((u) => u.id !== id))
      })
    },
    [queryClient, sessionId, write],
  )

  /**
   * A failure is told in a toast as well as on its row: the row is in a panel
   * that may be collapsed or, on a narrow screen, behind a button, and a failed
   * upload nobody sees is one the reader finds out about when the agent says it
   * never got the file.
   */
  const toastFailure = useCallback(
    (name: string, reason: string) => {
      toast.add({
        title: t('sessions.usedPanel.failedToast', { name }),
        description: reason,
        type: 'error',
      })
    },
    [t],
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
          toastFailure(file.name, t('sessions.attachments.tooLargeForSession'))
          continue
        }

        const controller = new AbortController()
        controllers.set(id, controller)
        write((prev) => [...prev, { ...base, progress: 0, status: 'uploading' }])

        const upload = postApiSessionsIdFiles({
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
            settleDone(id)
          })
          .catch((error) => {
            // Aborted by `cancel` below, not a real failure — drop the row
            // rather than show an error for something the user asked to stop.
            if (controller.signal.aborted) {
              write((prev) => prev.filter((u) => u.id !== id))
              return
            }
            write((prev) => prev.map((u) => (u.id === id ? { ...u, status: 'error', error } : u)))
            toastFailure(file.name, apiErrorMessage(error, t('sessions.attachments.uploadFailed')))
          })
          .finally(() => controllers.delete(id))
        track(sessionId, upload)
      }
    },
    [sessionId, write, patchProgress, settleDone, toastFailure, t],
  )

  /**
   * Attaches Jira tasks by key — each one the server fetches from Jira, renders
   * to Markdown and stores as a session file, so what comes back is a
   * `SessionFile` (with an `origin` naming the task) and from there it is an
   * ordinary file of the session, the agent's to use at once.
   *
   * Every key gets its entry at once, in the same `uploading` state a file
   * being uploaded has, and the requests run in parallel. Four ways a request
   * can end:
   *
   * - saved: the entry becomes `done` and holds the file;
   * - `alreadyInSession`: this task is already attached to the session, so the
   *   server added nothing — the entry goes and a toast says why;
   * - the reader took it back while it was saving: see `discardedTasks`;
   * - failed: the entry becomes an error the reader can dismiss.
   *
   * A key already being saved here is skipped — the picker marks the tasks
   * that are in the session, but a second route in (a double click) should not
   * make two entries.
   */
  const attachJira = useCallback(
    (keys: string[]) => {
      for (const key of keys) {
        const inFlight = store
          .get(uploadsAtom)
          .some((u) => u.jiraKey === key && u.status === 'uploading')
        if (inFlight) continue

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

        const save = attachSessionJiraIssue({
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
              // Saved after the reader took the row back. Gone again — unless
              // another entry holds this very file, which is theirs to keep.
              // That includes one still being saved for the same task: the
              // server answers a second request for a task it has already
              // stored with that task's file, so taking the task back and
              // picking it again before the first answer lands must not
              // delete what the second is about to be handed.
              const heldElsewhere = store
                .get(uploadsAtom)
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
            settleDone(id)
          })
          .catch((error) => {
            if (discardedTasks.delete(id)) return
            write((prev) => prev.map((u) => (u.id === id ? { ...u, status: 'error', error } : u)))
            toastFailure(key, apiErrorMessage(error, t('jira.chip.saveFailed')))
          })
        track(sessionId, save)
      }
    },
    [sessionId, store, uploadsAtom, invalidate, write, settleDone, toastFailure, t],
  )

  const cancel = useCallback(
    (id: string) => {
      const controller = controllers.get(id)
      if (controller) {
        controller.abort()
        return
      }
      // No upload to abort: a Jira task still being saved. See `discardedTasks`.
      const task = store.get(uploadsAtom).find((u) => u.id === id)
      if (task?.jiraKey && task.status === 'uploading') {
        discardedTasks.add(id)
        write((prev) => prev.filter((u) => u.id !== id))
      }
    },
    [store, uploadsAtom, write],
  )

  /** Takes an entry out of the list: a failed one the reader has read, or a
   * finished one whose file has just been removed from the session. */
  const dismiss = useCallback(
    (id: string) => write((prev) => prev.filter((u) => u.id !== id)),
    [write],
  )

  return { uploads, attach, attachJira, cancel, dismiss }
}
