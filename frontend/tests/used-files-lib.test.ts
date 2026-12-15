// What the "Used in this session" panel lists (lib/used-files.ts): the server's
// files and this tab's own uploads, merged, grouped and ordered. Pure, so every
// rule is pinned here without a DOM; the panel that draws them is
// tests/used-panel.test.tsx.
//
//   U1  groups: Tasks, then Images, then Files — a group with nothing in it is
//       not returned at all;
//   U2  newest first inside a group, in-flight uploads ahead of listed files;
//   U3  a task is `KEY Summary`, a file its name;
//   U4  a finished upload is one row — the listed file once the list has it,
//       its own answer until then — never two;
//   U5  a file the server lists but cannot serve is listed, as unavailable;
//   U6  the keys the picker marks.

import { expect, test } from 'bun:test'
import type {
  AttachmentUpload,
  SessionFile,
} from '../src/features/sessions/hooks/use-session-files'
import {
  attachedTaskKeys,
  taskLabel,
  usedGroups,
  usedRowCount,
} from '../src/features/sessions/lib/used-files'
import { origin } from './jira-fixtures'

const file = (id: string, o: Partial<SessionFile> = {}): SessionFile => ({
  id,
  sessionId: 's1',
  originalFilename: `${id}.txt`,
  mimeType: 'text/plain',
  sizeBytes: 10,
  checksum: `sum-${id}`,
  status: 'ready',
  lineCount: 1,
  pageCount: null,
  origin: null,
  createdAt: '2026-09-04T10:00:00.000Z',
  ...o,
})
const image = (id: string, o: Partial<SessionFile> = {}) =>
  file(id, { originalFilename: `${id}.png`, mimeType: 'image/png', ...o })
const task = (key: string, id: string, o: Partial<SessionFile> = {}) =>
  file(id, {
    originalFilename: `${key}.md`,
    mimeType: 'text/markdown',
    origin: origin(key),
    ...o,
  })
const at = (s: number) => `2026-09-04T10:00:${String(s).padStart(2, '0')}.000Z`

let seq = 0
const upload = (o: Partial<AttachmentUpload> & { name: string }): AttachmentUpload => ({
  id: `up-${seq++}`,
  size: 5,
  mimeType: 'text/plain',
  progress: 0,
  status: 'uploading',
  ...o,
})

/** `group:key` for every row, so a failure prints the whole shape. */
const shape = (groups: ReturnType<typeof usedGroups>) =>
  groups.map((g) => `${g.group}[${g.rows.map((r) => r.key).join(',')}]`)

// --- U1 ------------------------------------------------------------------------

test('groups come out as Tasks, Images, Files — whatever order the files were listed in', () => {
  const groups = usedGroups([file('f1'), image('i1'), task('AB-1', 't1')], [])
  expect(groups.map((g) => g.group)).toEqual(['tasks', 'images', 'files'])
})

test('a group with nothing in it is not returned', () => {
  expect(usedGroups([file('f1')], []).map((g) => g.group)).toEqual(['files'])
  expect(usedGroups([image('i1'), task('AB-1', 't1')], []).map((g) => g.group)).toEqual([
    'tasks',
    'images',
  ])
})

test('nothing at all is no groups, and a count of zero', () => {
  expect(usedGroups([], [])).toEqual([])
  expect(usedGroups(undefined, [])).toEqual([])
  expect(usedRowCount([])).toBe(0)
})

test('the row count adds up every group', () => {
  const groups = usedGroups([file('f1'), file('f2'), image('i1'), task('AB-1', 't1')], [])
  expect(usedRowCount(groups)).toBe(4)
})

test('only the four inline image types are images; anything else with an image-ish name is a file', () => {
  const groups = usedGroups(
    [
      image('a', { mimeType: 'image/jpeg' }),
      image('b', { mimeType: 'image/webp' }),
      image('c', { mimeType: 'image/gif' }),
      image('d', { mimeType: 'image/svg+xml' }),
      image('e', { mimeType: 'image/heic' }),
    ],
    [],
  )
  // Same instant, so id order — see below.
  expect(shape(groups)).toEqual(['images[file:c,file:b,file:a]', 'files[file:e,file:d]'])
})

// --- U2 ------------------------------------------------------------------------

test('inside a group the newest file is first', () => {
  const groups = usedGroups(
    [file('old', { createdAt: at(1) }), file('new', { createdAt: at(9) }), file('mid', { createdAt: at(5) })],
    [],
  )
  expect(shape(groups)).toEqual(['files[file:new,file:mid,file:old]'])
})

test('files made in the same instant are ordered by id, so the order never depends on the listing', () => {
  const a = file('a', { createdAt: at(1) })
  const b = file('b', { createdAt: at(1) })
  expect(shape(usedGroups([a, b], []))).toEqual(shape(usedGroups([b, a], [])))
})

test('uploads in flight come ahead of the listed files of their group, newest first', () => {
  const first = upload({ name: 'first.txt' })
  const second = upload({ name: 'second.txt' })
  const groups = usedGroups([file('f1', { createdAt: at(50) })], [first, second])
  expect(shape(groups)).toEqual([`files[upload:${second.id},upload:${first.id},file:f1]`])
})

test('an upload goes in the group its type says: an image upload is an image', () => {
  const pic = upload({ name: 'shot.png', mimeType: 'image/png' })
  const groups = usedGroups([], [pic])
  expect(groups.map((g) => g.group)).toEqual(['images'])
})

// --- U3 ------------------------------------------------------------------------

test('a task is "KEY Summary" and a file is its name', () => {
  const groups = usedGroups([task('AB-7', 't1'), file('report')], [])
  const [tasks, files] = groups
  expect(tasks?.rows[0]?.label).toBe('AB-7 Summary of AB-7')
  expect(files?.rows[0]?.label).toBe('report.txt')
})

test('a task with no summary is just its key', () => {
  expect(taskLabel({ key: 'AB-1', summary: '   ' })).toBe('AB-1')
  expect(taskLabel({ key: 'AB-1', summary: ' Fix it ' })).toBe('AB-1 Fix it')
})

test('a task still being saved is its key, in the Tasks group, with no file yet', () => {
  const saving = upload({ name: 'AB-3', jiraKey: 'AB-3', mimeType: 'text/markdown' })
  const [tasks] = usedGroups([], [saving])
  expect(tasks?.group).toBe('tasks')
  expect(tasks?.rows[0]).toMatchObject({ label: 'AB-3', state: 'uploading', file: null })
})

test('a failed upload is a failed row that keeps its upload to dismiss', () => {
  const failed = upload({ name: 'x.bin', status: 'error', error: new Error('no') })
  const [files] = usedGroups([], [failed])
  expect(files?.rows[0]).toMatchObject({ state: 'failed', label: 'x.bin', file: null })
  expect(files?.rows[0]?.upload).toBe(failed)
})

// --- U4 ------------------------------------------------------------------------

test('a finished upload is shown from its own answer until the list has the file', () => {
  const answer = file('f1', { originalFilename: 'fresh.txt' })
  const done = upload({ name: 'fresh.txt', status: 'done', progress: 100, serverFile: answer })
  const [files] = usedGroups([], [done])
  expect(files?.rows).toHaveLength(1)
  expect(files?.rows[0]).toMatchObject({ key: 'file:f1', state: 'ready', label: 'fresh.txt' })
  expect(files?.rows[0]?.file).toBe(answer)
})

test('once the list has it the file is one row — the listed one — and the upload is only remembered behind it', () => {
  const answer = file('f1')
  const listed = file('f1', { sizeBytes: 99 })
  const done = upload({ name: 'f1.txt', status: 'done', progress: 100, serverFile: answer })
  const [files] = usedGroups([listed], [done])
  expect(files?.rows).toHaveLength(1)
  expect(files?.rows[0]?.file).toBe(listed)
  expect(files?.rows[0]?.upload).toBe(done)
})

test('a saved task is a Tasks row labelled from its origin, not from the upload', () => {
  const answer = task('AB-4', 't4')
  const done = upload({ name: 'AB-4.md', jiraKey: 'AB-4', status: 'done', serverFile: answer })
  const [tasks] = usedGroups([], [done])
  expect(tasks?.rows[0]?.label).toBe('AB-4 Summary of AB-4')
})

// --- U5 ------------------------------------------------------------------------

test('a missing or unreadable file is listed, as unavailable', () => {
  const groups = usedGroups([file('gone', { status: 'missing' }), file('bad', { status: 'unreadable' })], [])
  expect(groups[0]?.rows.map((r) => r.state)).toEqual(['unavailable', 'unavailable'])
})

// --- U6 ------------------------------------------------------------------------

test('the keys the picker marks: readable listed tasks, plus tasks being saved or just saved here', () => {
  const keys = attachedTaskKeys(
    [task('AB-1', 't1'), task('AB-2', 't2', { status: 'missing' }), file('plain')],
    [
      upload({ name: 'AB-3', jiraKey: 'AB-3' }),
      upload({ name: 'AB-4', jiraKey: 'AB-4', status: 'error' }),
      upload({ name: 'a.txt' }),
    ],
  )
  expect([...keys].sort()).toEqual(['AB-1', 'AB-3'])
})

test('with the list not loaded, only this tab’s tasks are marked', () => {
  expect([...attachedTaskKeys(undefined, [upload({ name: 'AB-3', jiraKey: 'AB-3' })])]).toEqual([
    'AB-3',
  ])
})
