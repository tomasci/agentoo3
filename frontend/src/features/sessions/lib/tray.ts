import type { AttachmentUpload, SessionFile } from '../hooks/use-session-files'

/**
 * What the composer's tray shows, worked out from two things that each know
 * half of it: this tab's own tiles (an upload in flight, a failure, a file it
 * finished — with the `File` to preview) and the server's list of the
 * session's files, whose `waiting` flag is the one answer every client shares
 * for "will this go with the next message?". Pure on purpose: the rules are
 * the interesting part, and `use-session-files.ts` only has to feed them.
 */

const REHYDRATED_PREFIX = 'rehydrated-'

/** The tile id of a file this tab never uploaded — one that came from another
 * device, the Telegram task picker, or an earlier visit. Derived from the file,
 * so it is the same on every render and `dismiss` can find the file again. */
export const rehydratedId = (fileId: string) => `${REHYDRATED_PREFIX}${fileId}`

/** The server file a `rehydratedId` was made from, or `null` for any other id. */
export function rehydratedFileId(tileId: string): string | null {
  return tileId.startsWith(REHYDRATED_PREFIX) ? tileId.slice(REHYDRATED_PREFIX.length) : null
}

/** Whether a file is going out with the next message. `ready` as well as
 * `waiting`: a file whose blob has gone missing is never announced to the
 * agent, so there is nothing for a chip to promise. */
export function isWaiting(file: SessionFile): boolean {
  return file.waiting && file.status === 'ready'
}

/** The server file a finished tile holds, or `undefined` for a tile that is
 * still uploading, failed, or never had one. */
export function doneFileId(upload: AttachmentUpload): string | undefined {
  return upload.status === 'done' ? upload.serverFile?.id : undefined
}

const byCreatedAt = (a: SessionFile, b: SessionFile) =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1

/**
 * The tray: this tab's tiles, plus whatever else the server says is waiting.
 *
 * - A tile still uploading, saving or failed is always kept — the server has
 *   no say about a request that has not finished.
 * - A finished tile is kept while the server still lists its file as waiting
 *   (it holds the `File`, so an image previews instantly) and dropped once the
 *   file is no longer waiting — a message took it, from here or from Telegram —
 *   or gone. "Gone" is only believed from a `settled` list, one that is loaded
 *   and neither being re-fetched nor failed: a list read before the upload
 *   finished does not have the file yet, and must not make a tile that was
 *   just completed blink out.
 * - Every waiting file with no tile of its own gets one, after this tab's own,
 *   oldest first: that is how a task attached from a phone shows up here. A
 *   Jira task still being saved here stands for the waiting copy of that task
 *   as well, so the two are not shown side by side while the answer is on its
 *   way.
 * - `hidden` ids are never shown: files this tab just sent or removed, until
 *   the list catches up (see `useAttachmentUploads`).
 */
export function mergeTray({
  local,
  files,
  settled,
  hidden,
}: {
  local: readonly AttachmentUpload[]
  files: readonly SessionFile[] | undefined
  settled: boolean
  hidden: ReadonlySet<string>
}): AttachmentUpload[] {
  const byId = new Map((files ?? []).map((file) => [file.id, file]))

  const kept = local.filter((upload) => {
    const fileId = doneFileId(upload)
    if (fileId === undefined) return true
    if (hidden.has(fileId)) return false
    const live = byId.get(fileId)
    return live ? isWaiting(live) : !(settled && files !== undefined)
  })

  const represented = new Set<string>()
  const saving = new Set<string>()
  for (const upload of kept) {
    if (upload.serverFile) represented.add(upload.serverFile.id)
    if (upload.status === 'uploading' && upload.jiraKey) saving.add(upload.jiraKey)
  }

  const fromServer = [...(files ?? [])]
    .filter(
      (file) =>
        isWaiting(file) &&
        !hidden.has(file.id) &&
        !represented.has(file.id) &&
        !(file.origin && saving.has(file.origin.key)),
    )
    .sort(byCreatedAt)
    .map(
      (file): AttachmentUpload => ({
        id: rehydratedId(file.id),
        name: file.originalFilename,
        size: file.sizeBytes,
        mimeType: file.mimeType,
        progress: 100,
        status: 'done',
        serverFile: file,
      }),
    )

  return [...kept, ...fromServer]
}
