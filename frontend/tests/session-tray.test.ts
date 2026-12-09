// features/sessions/lib/tray.ts on its own: how this tab's tiles and the
// server's list of waiting files become the composer's tray. The hook that
// feeds it (use-session-files.ts) is tests/use-session-files-tray.test.tsx;
// this is the rule table, with no React in the way.

import { expect, test } from 'bun:test'
import type { AttachmentUpload, SessionFile } from '../src/features/sessions/hooks/use-session-files'
import {
  doneFileId,
  isWaiting,
  mergeTray,
  rehydratedFileId,
  rehydratedId,
} from '../src/features/sessions/lib/tray'
import { origin } from './jira-fixtures'

const file = (id: string, o: Partial<SessionFile> = {}): SessionFile => ({
  id,
  sessionId: 's1',
  originalFilename: `${id}.txt`,
  mimeType: 'text/plain',
  sizeBytes: 10,
  checksum: 'abc',
  status: 'ready',
  lineCount: 1,
  pageCount: null,
  origin: null,
  waiting: true,
  createdAt: '2026-09-04T10:00:00.000Z',
  ...o,
})

const tile = (id: string, o: Partial<AttachmentUpload> = {}): AttachmentUpload => ({
  id,
  name: `${id}.txt`,
  size: 10,
  mimeType: 'text/plain',
  progress: 0,
  status: 'uploading',
  ...o,
})
const done = (id: string, fileId = `srv-${id}`): AttachmentUpload =>
  tile(id, { status: 'done', progress: 100, serverFile: file(fileId) })

const NONE: ReadonlySet<string> = new Set()
const ids = (tray: AttachmentUpload[]) => tray.map((u) => u.serverFile?.id ?? u.id)

const merge = (
  local: AttachmentUpload[],
  files: SessionFile[] | undefined,
  o: { settled?: boolean; hidden?: ReadonlySet<string> } = {},
) => mergeTray({ local, files, settled: o.settled ?? true, hidden: o.hidden ?? NONE })

test('isWaiting: waiting and ready, nothing less', () => {
  expect(isWaiting(file('a'))).toBe(true)
  expect(isWaiting(file('a', { waiting: false }))).toBe(false)
  expect(isWaiting(file('a', { status: 'missing' }))).toBe(false)
  expect(isWaiting(file('a', { status: 'unreadable' }))).toBe(false)
})

test('doneFileId: only a finished tile has one', () => {
  expect(doneFileId(done('a'))).toBe('srv-a')
  expect(doneFileId(tile('b'))).toBeUndefined()
  expect(doneFileId(tile('c', { status: 'error' }))).toBeUndefined()
})

test('a built tile id names its file again', () => {
  expect(rehydratedFileId(rehydratedId('f1'))).toBe('f1')
  expect(rehydratedFileId('upload-3')).toBeNull()
})

test('server files with no tile get one each, built from the file, in creation order', () => {
  const tray = merge(
    [],
    [
      file('late', { createdAt: '2026-09-04T10:00:09.000Z' }),
      file('early', { createdAt: '2026-09-04T10:00:01.000Z', originalFilename: 'shot.png', sizeBytes: 99 }),
    ],
  )

  expect(ids(tray)).toEqual(['early', 'late'])
  expect(tray[0]).toMatchObject({
    id: rehydratedId('early'),
    name: 'shot.png',
    size: 99,
    progress: 100,
    status: 'done',
  })
  expect(tray[0]?.file).toBeUndefined()
})

test('files created in the same instant keep a fixed order, whatever order the server listed them in', () => {
  const a = file('a')
  const b = file('b')
  expect(ids(merge([], [a, b]))).toEqual(ids(merge([], [b, a])))
})

test('a file that is not waiting is not offered', () => {
  expect(merge([], [file('a', { waiting: false }), file('b', { status: 'missing' })])).toEqual([])
})

test('with no list yet, every local tile stands and nothing is added', () => {
  const local = [tile('u1'), done('d1'), tile('e1', { status: 'error' })]
  expect(merge(local, undefined, { settled: false })).toEqual(local)
  // Even if a caller claimed it settled: no list is no evidence.
  expect(merge(local, undefined, { settled: true })).toEqual(local)
})

test('a finished tile stays while its file is listed as waiting', () => {
  const tray = merge([done('d1', 'f1')], [file('f1')])
  expect(tray.map((u) => u.id)).toEqual(['d1'])
})

test('a finished tile goes when its file is listed as not waiting, settled or not', () => {
  for (const settled of [true, false]) {
    expect(merge([done('d1', 'f1')], [file('f1', { waiting: false })], { settled })).toEqual([])
  }
})

test('a finished tile goes when its file is not listed — but only from a settled list', () => {
  expect(merge([done('d1', 'f1')], [], { settled: true })).toEqual([])
  expect(merge([done('d1', 'f1')], [], { settled: false }).map((u) => u.id)).toEqual(['d1'])
})

test('a tile still uploading, or failed, is never removed by the list', () => {
  const local = [tile('u1'), tile('e1', { status: 'error' })]
  expect(merge(local, [], { settled: true })).toEqual(local)
})

test('a server file a local tile holds is one tile, the local one', () => {
  const mine = done('d1', 'f1')
  const tray = merge([mine], [file('f1'), file('f2')])
  expect(tray[0]).toBe(mine)
  expect(ids(tray)).toEqual(['f1', 'f2'])
})

test('hidden ids are removed from local tiles and from the list alike', () => {
  const tray = merge([done('d1', 'f1')], [file('f1'), file('f2')], { hidden: new Set(['f1']) })
  expect(ids(tray)).toEqual(['f2'])
})

test('a hidden id hides a finished tile even before any list has been read', () => {
  expect(merge([done('d1', 'f1')], undefined, { hidden: new Set(['f1']) })).toEqual([])
})

test('a task being saved here stands for the waiting copy of that task', () => {
  const saving = tile('t1', { jiraKey: 'AB-1', name: 'AB-1' })
  const tray = merge(
    [saving],
    [file('f1', { origin: origin('AB-1') }), file('f2', { origin: origin('AB-2') })],
  )
  expect(ids(tray)).toEqual(['t1', 'f2'])
})

test('a failed task does not stand for anything: its waiting copy shows', () => {
  const failed = tile('t1', { jiraKey: 'AB-1', status: 'error' })
  const tray = merge([failed], [file('f1', { origin: origin('AB-1') })])
  expect(ids(tray)).toEqual(['t1', 'f1'])
})

test('local tiles keep their order and come before the server’s', () => {
  const tray = merge([tile('u2'), done('d1', 'f1'), tile('u1')], [file('z'), file('f1'), file('a')])
  expect(ids(tray)).toEqual(['u2', 'f1', 'u1', 'a', 'z'])
})
