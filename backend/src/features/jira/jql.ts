// The JQL this feature sends, built by pure functions so that every shape of
// search is testable as an exact string.
//
// Input reaches these from two places: the project's own settings (the Jira
// project keys and the extra filter, written by whoever set the project up) and
// the search box (typed by whoever is using the composer). Neither is trusted to
// be well formed. Search text is reduced to words before it goes anywhere near a
// query, and what is left is quoted as a JQL string, so that nothing typed in the
// box can add a clause, widen the scope, or end the query early. The extra filter
// is the one piece of JQL taken as written: it is the project owner's own, and is
// only ever ANDed with the scope, in parentheses.

import type { JiraIssueTab } from './schema'

/** What a list row needs. */
export const LIST_FIELDS = ['summary', 'status', 'issuetype', 'priority', 'assignee', 'updated']

/** What the document and the detail view need. */
export const DETAIL_FIELDS = [
  'summary',
  'status',
  'issuetype',
  'priority',
  'assignee',
  'reporter',
  'labels',
  'components',
  'parent',
  'subtasks',
  'issuelinks',
  'description',
  'attachment',
  'created',
  'updated',
  'fixVersions',
  'project',
]

export interface Scope {
  /** Jira project keys; empty means every project on the site. */
  projectKeys: string[]
  /** Extra JQL, without an ORDER BY. */
  defaultJql: string | null
}

/** A JQL string literal's contents: backslash and double quote escaped. */
export function escapeJqlString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

const quoted = (value: string): string => `"${escapeJqlString(value)}"`

/**
 * Whether `jql` has an ORDER BY of its own, outside any quoted string. A project
 * filter must not: the scope is ANDed onto a query that sorts itself, and a
 * second ORDER BY is a syntax error in every list and search from then on.
 */
export function hasOrderBy(jql: string): boolean {
  const unquoted = jql.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""')
  return /\border\s+by\b/i.test(unquoted)
}

/** The scope as a JQL condition, or '' when it restricts nothing. */
export function scopeClause(scope: Scope): string {
  const parts: string[] = []
  if (scope.projectKeys.length > 0) {
    parts.push(`project in (${scope.projectKeys.map(quoted).join(', ')})`)
  }
  const extra = scope.defaultJql?.trim()
  if (extra) parts.push(`(${extra})`)
  return parts.join(' AND ')
}

/** Jira's enhanced search refuses a query that is only an ORDER BY ("unbounded"),
 * and the 'all' tab of a project with no scope would be exactly that. This says
 * nothing a real issue could fail: every issue was created after 1970. */
const BOUND = 'created >= "1970-01-01"'

function compose(conditions: string[], orderBy: string): string {
  const where = conditions.filter((c) => c !== '').join(' AND ')
  return `${where === '' ? BOUND : where} ORDER BY ${orderBy}`
}

/**
 * The JQL for a tab (no search text): mine, recently viewed, or everything in
 * scope.
 */
export function tabJql(tab: JiraIssueTab, scope: Scope): string {
  const clause = scopeClause(scope)
  switch (tab) {
    case 'mine':
      return compose([clause, 'assignee = currentUser()', 'statusCategory != Done'], 'updated DESC')
    case 'recent':
      return compose([clause, 'issue in issueHistory()'], 'lastViewed DESC')
    case 'all':
      return compose([clause], 'updated DESC')
  }
}

// --- search text -----------------------------------------------------------------

export type SearchIntent =
  | { kind: 'empty' }
  /** `AB-1234`: the issue, fetched by key. Uppercased, as Jira's keys are. */
  | { kind: 'key'; key: string }
  /** `1234`: the number, to be tried against each of the project's Jira keys. */
  | { kind: 'number'; number: string }
  | { kind: 'text'; terms: string }

const KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]*-\d+$/

/** Characters Lucene (and so Jira's text search) reads as syntax. They are
 * replaced with spaces, not escaped: a person searching "fix: login (again)" means
 * the words. */
const RESERVED = /[+\-&|!(){}[\]^~*?:\\/"']/g

/** The words in `q`, reserved characters turned to spaces and whitespace collapsed. */
export function searchTerms(q: string): string {
  return q.replace(RESERVED, ' ').replace(/\s+/g, ' ').trim()
}

/**
 * What a search box entry asks for. A key and a bare number are looked up
 * directly rather than searched, because a key that does not exist is an error
 * in JQL, not an empty result, and a bare number is not text in any summary a
 * person means.
 */
export function classifySearch(q: string | undefined): SearchIntent {
  const trimmed = (q ?? '').trim()
  if (trimmed === '') return { kind: 'empty' }
  if (KEY_PATTERN.test(trimmed)) return { kind: 'key', key: trimmed.toUpperCase() }
  if (/^\d+$/.test(trimmed)) return { kind: 'number', number: trimmed }
  return { kind: 'text', terms: searchTerms(trimmed) }
}

/**
 * The text search: the scope, and the summary starting with each word typed (the
 * last one as a prefix, so results appear while typing). Null when no words
 * remain once the reserved characters are gone: the caller returns an empty list,
 * since a query for nothing would return everything.
 */
export function textSearchJql(terms: string, scope: Scope): string | null {
  const words = searchTerms(terms)
  if (words === '') return null
  return compose([scopeClause(scope), `summary ~ ${quoted(`${words}*`)}`], 'updated DESC')
}

/** At most this many Jira projects are tried for a bare number. */
export const MAX_NUMBER_KEYS = 10

/** `AB-1234`, `CD-1234`, ... for a bare number, one per project key in scope. */
export function keysForNumber(number: string, projectKeys: string[]): string[] {
  return projectKeys.slice(0, MAX_NUMBER_KEYS).map((key) => `${key}-${number}`)
}

/**
 * Whether the brackets and quotes in `jql` balance. JQL from the agent is ANDed
 * onto the scope in parentheses; a stray `)` in it would close them early and
 * let the rest of the query reach past the project's keys.
 */
export function jqlIsBalanced(jql: string): boolean {
  const unquoted = jql.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""')
  if (/["']/.test(unquoted.replace(/""/g, ''))) return false
  let depth = 0
  for (const char of unquoted) {
    if (char === '(') depth += 1
    if (char === ')') depth -= 1
    if (depth < 0) return false
  }
  return depth === 0
}

/** The agent's own JQL, inside the project's scope, newest update first. */
export function agentSearchJql(jql: string, scope: Scope): string {
  return compose([scopeClause(scope), `(${jql})`], 'updated DESC')
}
