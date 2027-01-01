// features/export/lib/export-request.ts on its own: what the dialog's choices
// add up to, when there is anything to export at all, and the GET /api/export
// URL they become. The URL's words are the backend's (features/export/
// schema.ts), so a change here that the server would not understand shows up
// as a failing expectation rather than a 400 in someone's browser.

import { expect, test } from 'bun:test'
import {
  canExport,
  EXPORT_PARTS,
  type ExportPart,
  exportDownloadUrl,
  totalsFor,
} from '../src/features/export/lib/export-request'

const A = 'aaaaaaaa-0000-4000-8000-000000000000'
const B = 'bbbbbbbb-0000-4000-8000-000000000000'
const ALL = [A, B]

const project = (id: string, sessions: number, files: number, bytes: number) => ({
  id,
  name: id.slice(0, 1),
  slug: id.slice(0, 1),
  sessions,
  assets: { count: files, bytes },
  envFiles: 1,
  ideas: 2,
  automations: 3,
})
const PROJECTS = [project(A, 5, 2, 100), project(B, 1, 1, 50)]

const parts = (...list: ExportPart[]) => new Set(list)
const every = new Set(EXPORT_PARTS)

test('totals sum the chosen projects, or all of them when the list is unknown', () => {
  expect(totalsFor(PROJECTS, null)).toEqual({
    sessions: 6,
    assetCount: 3,
    assetBytes: 150,
    envFiles: 2,
    ideas: 4,
    automations: 6,
  })
  expect(totalsFor(PROJECTS, new Set([B]))).toMatchObject({ sessions: 1, assetBytes: 50 })
  expect(totalsFor(PROJECTS, new Set())).toMatchObject({ sessions: 0, assetCount: 0 })
})

test('there is something to export unless no part, or only project parts with no projects, is chosen', () => {
  expect(canExport({ parts: every, projectIds: null })).toBe(true)
  expect(canExport({ parts: parts(), projectIds: null })).toBe(false)
  expect(canExport({ parts: parts('sessions'), projectIds: new Set() })).toBe(false)
  expect(canExport({ parts: parts('sessions', 'system'), projectIds: new Set() })).toBe(true)
  expect(canExport({ parts: parts('system'), projectIds: new Set() })).toBe(true)
  expect(canExport({ parts: parts('assets'), projectIds: new Set([A]) })).toBe(true)
})

test('every project chosen, or an unknown list, leaves projects off the URL', () => {
  expect(exportDownloadUrl({ parts: every, projectIds: null }, [])).toBe(
    '/api/export?include=sessions,assets,envFiles,ideas,automations,system',
  )
  expect(exportDownloadUrl({ parts: every, projectIds: new Set(ALL) }, ALL)).toBe(
    '/api/export?include=sessions,assets,envFiles,ideas,automations,system',
  )
})

test('a subset of projects is listed in the order the server listed them', () => {
  expect(
    exportDownloadUrl({ parts: parts('ideas', 'sessions'), projectIds: new Set([B]) }, ALL),
  ).toBe(`/api/export?include=sessions,ideas&projects=${B}`)
  expect(
    exportDownloadUrl({ parts: parts('sessions'), projectIds: new Set([B, A]) }, [B, A, 'c']),
  ).toBe(`/api/export?include=sessions&projects=${B},${A}`)
})

test('no projects is an explicit empty list; system alone needs no projects parameter', () => {
  expect(
    exportDownloadUrl({ parts: parts('sessions', 'system'), projectIds: new Set() }, ALL),
  ).toBe('/api/export?include=sessions,system&projects=')
  expect(exportDownloadUrl({ parts: parts('system'), projectIds: new Set([A]) }, ALL)).toBe(
    '/api/export?include=system',
  )
})
