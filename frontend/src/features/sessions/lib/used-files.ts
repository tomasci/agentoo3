import {
  type AttachmentUpload,
  jiraKeyOf,
  jiraOriginOf,
  type SessionFile,
} from '../hooks/use-session-files'
import { isInlineImage } from './attachments'

/**
 * What the "Used in this session" panel lists, worked out from two things that
 * each know half of it: the server's list of the session's files — every
 * non-deleted one, however it got there: uploaded here, picked from Jira, a
 * copy the agent made itself, attached from another device — and this tab's own
 * uploads, which the server cannot know about until they finish (one in
 * flight, one that failed, a task still being saved). Pure on purpose: the
 * rules are the interesting part, and the panel only has to draw them.
 */

export type UsedGroup = 'tasks' | 'images' | 'files'

/** The order the panel shows its groups in. */
export const USED_GROUPS: readonly UsedGroup[] = ['tasks', 'images', 'files']

export interface UsedRow {
  /** Stable across renders and across an upload turning into a listed file —
   * as far as it can be: a finished upload is keyed by the file it became. */
  key: string
  group: UsedGroup
  /** `ready` and `unavailable` are files the session holds (`unavailable`: its
   * bytes are gone or unreadable, so there is nothing to open); `uploading` and
   * `failed` are this tab's own, with no file yet. */
  state: 'ready' | 'unavailable' | 'uploading' | 'failed'
  /** The one line the row says: a file's name, or `KEY Summary` for a task. */
  label: string
  /** The session's file, for every row that has one. A just-finished upload
   * stands in for it until the list is read again. */
  file: SessionFile | null
  /** This tab's upload behind the row, when there is one — to cancel it,
   * dismiss it, or take it out of the list once its file is removed. */
  upload: AttachmentUpload | null
}

export interface UsedGroupRows {
  group: UsedGroup
  rows: UsedRow[]
}

/** `KEY Summary`. A task whose summary is blank is just its key. */
export function taskLabel(origin: { key: string; summary: string }): string {
  const summary = origin.summary.trim()
  return summary ? `${origin.key} ${summary}` : origin.key
}

function fileRow(file: SessionFile, upload: AttachmentUpload | null): UsedRow {
  const origin = file.origin?.kind === 'jira' ? file.origin : null
  return {
    key: `file:${file.id}`,
    group: origin ? 'tasks' : isInlineImage(file.mimeType) ? 'images' : 'files',
    state: file.status === 'ready' ? 'ready' : 'unavailable',
    label: origin ? taskLabel(origin) : file.originalFilename,
    file,
    upload,
  }
}

function uploadRow(upload: AttachmentUpload): UsedRow {
  const jiraKey = jiraKeyOf(upload)
  const origin = jiraOriginOf(upload)
  return {
    key: `upload:${upload.id}`,
    group: jiraKey ? 'tasks' : isInlineImage(upload.mimeType) ? 'images' : 'files',
    state: upload.status === 'error' ? 'failed' : 'uploading',
    label: origin ? taskLabel(origin) : (jiraKey ?? upload.name),
    file: null,
    upload,
  }
}

// Newest first. ISO timestamps from one backend sort as strings; the id breaks
// a tie so the order never depends on how the server happened to list them.
const newestFirst = (a: SessionFile, b: SessionFile) =>
  a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1

/**
 * The panel's groups, in `USED_GROUPS` order, each newest first, and only the
 * ones that have something in them.
 *
 * - Every file the server lists is a row. One that is not `ready` is still
 *   listed — greyed, because the agent was told about it and the reader should
 *   see that it is broken — but has nothing to open.
 * - This tab's uploads still in flight or failed are rows of their own, ahead
 *   of the listed files in their group: they are happening now, which makes
 *   them the newest thing there is.
 * - An upload that finished is a row built from the file the server answered
 *   with, until the list has it too — then the listed file is the row and the
 *   upload is only remembered behind it. It never shows twice.
 *
 * `files` is `undefined` while the list has not loaded; the uploads alone are
 * shown then.
 */
export function usedGroups(
  files: readonly SessionFile[] | undefined,
  uploads: readonly AttachmentUpload[],
): UsedGroupRows[] {
  const listed = files ?? []
  const listedIds = new Set(listed.map((file) => file.id))
  const uploadByFileId = new Map<string, AttachmentUpload>()
  for (const upload of uploads) {
    if (upload.serverFile) uploadByFileId.set(upload.serverFile.id, upload)
  }

  // `uploads` is in the order they were started, so newest first is backwards.
  const local: UsedRow[] = []
  for (const upload of [...uploads].reverse()) {
    if (upload.status === 'done' && upload.serverFile) {
      if (!listedIds.has(upload.serverFile.id)) local.push(fileRow(upload.serverFile, upload))
      continue
    }
    local.push(uploadRow(upload))
  }

  const server = [...listed]
    .sort(newestFirst)
    .map((file) => fileRow(file, uploadByFileId.get(file.id) ?? null))

  const rows = [...local, ...server]
  return USED_GROUPS.map((group) => ({
    group,
    rows: rows.filter((row) => row.group === group),
  })).filter((entry) => entry.rows.length > 0)
}

/** How many rows the groups hold between them. */
export const usedRowCount = (groups: readonly UsedGroupRows[]): number =>
  groups.reduce((sum, entry) => sum + entry.rows.length, 0)

/**
 * The Jira tasks the session already has, by key, for the picker to mark:
 * every readable listed file that came from a task, plus the tasks this tab is
 * saving or has just saved. A failed save holds nothing — picking the task
 * again is the retry — and a file whose bytes are gone is not "in" the session
 * in any way that matters, so it can be attached again to replace it.
 */
export function attachedTaskKeys(
  files: readonly SessionFile[] | undefined,
  uploads: readonly AttachmentUpload[],
): ReadonlySet<string> {
  const keys = new Set<string>()
  for (const file of files ?? []) {
    if (file.status === 'ready' && file.origin?.kind === 'jira') keys.add(file.origin.key)
  }
  for (const upload of uploads) {
    const key = upload.status === 'error' ? null : jiraKeyOf(upload)
    if (key) keys.add(key)
  }
  return keys
}
