// Shared fixtures for the Jira tests: an issue as the list endpoint returns it, a
// stored copy's `origin`, a session file carrying one, and the thrown error a
// failed request produces.
//
// A helper rather than a test file (no `.test.` in the name), so `bun test`
// never runs it on its own; every Jira test file imports what it needs. Each
// still mocks the generated *clients* itself, through ./mock-module — which
// client answers what is the one thing that differs between them.

import { AxiosError, AxiosHeaders } from 'axios'
import type { JiraIssueSummary } from '../src/features/jira/hooks/use-jira'
import type { JiraOrigin } from '../src/features/jira/lib/types'
import type { SessionFile } from '../src/features/sessions/hooks/use-session-files'

export const T = '2026-09-04T10:00:00.000Z'

export const issue = (key: string, o: Partial<JiraIssueSummary> = {}): JiraIssueSummary => ({
  key,
  id: `id-${key}`,
  summary: `Summary of ${key}`,
  status: 'In Progress',
  statusCategory: 'indeterminate',
  issueType: 'Bug',
  priority: 'High',
  assignee: 'Ada Lovelace',
  updatedAt: T,
  url: `https://acme.atlassian.net/browse/${key}`,
  ...o,
})

export const origin = (key: string, o: Partial<JiraOrigin> = {}): JiraOrigin => ({
  kind: 'jira',
  key,
  summary: `Summary of ${key}`,
  status: 'In Progress',
  statusCategory: 'indeterminate',
  issueType: 'Bug',
  url: `https://acme.atlassian.net/browse/${key}`,
  issueUpdatedAt: T,
  fetchedAt: T,
  ...o,
})

/** A session file the way the attach endpoint returns one for a task. */
export const taskFile = (key: string, id: string, sessionId = 's1'): SessionFile => ({
  id,
  sessionId,
  originalFilename: `${key}.md`,
  mimeType: 'text/markdown',
  sizeBytes: 512,
  checksum: `sum-${id}`,
  status: 'ready',
  lineCount: 20,
  pageCount: null,
  origin: origin(key),
  waiting: true,
  createdAt: T,
})

/** A real axios error carrying a response body, the way the generated client
 * throws one under `throwOnError` for a non-2xx answer. */
export function httpError(status: number, data: unknown): AxiosError {
  const config = { headers: new AxiosHeaders() }
  return new AxiosError(
    `Request failed with status code ${status}`,
    AxiosError.ERR_BAD_REQUEST,
    config,
    {},
    { status, statusText: '', data, headers: {}, config },
  )
}
