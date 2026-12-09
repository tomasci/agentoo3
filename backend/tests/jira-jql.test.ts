// The JQL this feature sends, as exact strings. The builders are pure, so the
// scope, the tabs, the search intents and the escaping are all pinned here.

import { expect, test } from 'bun:test'
import './setup-env'
import {
  classifySearch,
  escapeJqlString,
  hasOrderBy,
  keysForNumber,
  MAX_NUMBER_KEYS,
  scopeClause,
  searchTerms,
  tabJql,
  textSearchJql,
} from '../src/features/jira/jql'

const none = { projectKeys: [], defaultJql: null }
const ab = { projectKeys: ['AB'], defaultJql: null }
const both = { projectKeys: ['AB', 'CD'], defaultJql: 'labels = backend OR component = Web' }

// --- scope -----------------------------------------------------------------------

test('no scope restricts nothing', () => {
  expect(scopeClause(none)).toBe('')
  expect(scopeClause({ projectKeys: [], defaultJql: '   ' })).toBe('')
})

test('project keys become a project in (...) clause, quoted', () => {
  expect(scopeClause(ab)).toBe('project in ("AB")')
  expect(scopeClause({ projectKeys: ['AB', 'CD'], defaultJql: null })).toBe(
    'project in ("AB", "CD")',
  )
})

test('the extra filter is parenthesised so its own OR cannot escape the scope', () => {
  expect(scopeClause({ projectKeys: [], defaultJql: 'labels = x OR labels = y' })).toBe(
    '(labels = x OR labels = y)',
  )
  expect(scopeClause(both)).toBe(
    'project in ("AB", "CD") AND (labels = backend OR component = Web)',
  )
})

// --- tabs ------------------------------------------------------------------------

test('the mine tab', () => {
  expect(tabJql('mine', ab)).toBe(
    'project in ("AB") AND assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC',
  )
  expect(tabJql('mine', none)).toBe(
    'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC',
  )
})

test('the recent tab sorts by last viewed', () => {
  expect(tabJql('recent', ab)).toBe(
    'project in ("AB") AND issue in issueHistory() ORDER BY lastViewed DESC',
  )
  expect(tabJql('recent', none)).toBe('issue in issueHistory() ORDER BY lastViewed DESC')
})

test('the all tab is the scope, newest update first', () => {
  expect(tabJql('all', both)).toBe(
    'project in ("AB", "CD") AND (labels = backend OR component = Web) ORDER BY updated DESC',
  )
})

test('the all tab of a project with no scope is bounded, since Jira refuses a bare ORDER BY', () => {
  expect(tabJql('all', none)).toBe('created >= "1970-01-01" ORDER BY updated DESC')
})

// --- ORDER BY in a filter --------------------------------------------------------

test('hasOrderBy finds an ORDER BY in any case and spacing', () => {
  expect(hasOrderBy('project = X ORDER BY created')).toBe(true)
  expect(hasOrderBy('project = X order by created')).toBe(true)
  expect(hasOrderBy('project = X\nOrder   By created')).toBe(true)
})

test('hasOrderBy ignores the words inside a quoted string', () => {
  expect(hasOrderBy('summary ~ "order by"')).toBe(false)
  expect(hasOrderBy("summary ~ 'order by' AND x = 1")).toBe(false)
  expect(hasOrderBy('summary ~ "say \\"hi\\" order by" ORDER BY created')).toBe(true)
})

test('hasOrderBy does not mistake other words for it', () => {
  expect(hasOrderBy('reorder = 1')).toBe(false)
  expect(hasOrderBy('labels = border')).toBe(false)
  expect(hasOrderBy('')).toBe(false)
})

// --- what a search box entry asks for --------------------------------------------

test('classifySearch', () => {
  expect(classifySearch(undefined)).toEqual({ kind: 'empty' })
  expect(classifySearch('   ')).toEqual({ kind: 'empty' })
  expect(classifySearch('AB-1234')).toEqual({ kind: 'key', key: 'AB-1234' })
  expect(classifySearch(' ab-1234 ')).toEqual({ kind: 'key', key: 'AB-1234' })
  expect(classifySearch('My_Proj2-7')).toEqual({ kind: 'key', key: 'MY_PROJ2-7' })
  expect(classifySearch('1234')).toEqual({ kind: 'number', number: '1234' })
  expect(classifySearch('login bug')).toEqual({ kind: 'text', terms: 'login bug' })
})

test('things that look a little like a key are text', () => {
  expect(classifySearch('AB-')).toEqual({ kind: 'text', terms: 'AB' })
  expect(classifySearch('AB-12 fix')).toEqual({ kind: 'text', terms: 'AB 12 fix' })
  expect(classifySearch('1AB-12')).toEqual({ kind: 'text', terms: '1AB 12' })
})

test('keysForNumber tries the number against each project key, up to a cap', () => {
  expect(keysForNumber('1234', ['AB', 'CD'])).toEqual(['AB-1234', 'CD-1234'])
  expect(keysForNumber('1234', [])).toEqual([])
  const many = Array.from({ length: 25 }, (_, i) => `P${i}`)
  expect(keysForNumber('1', many)).toHaveLength(MAX_NUMBER_KEYS)
})

// --- text search -----------------------------------------------------------------

test('Lucene-reserved characters become spaces and whitespace collapses', () => {
  expect(searchTerms('fix: login (again)!')).toBe('fix login again')
  expect(searchTerms('a+b-c&d|e!f(g)h{i}j[k]l^m~n*o?p:q\\r/s"t\'u')).toBe(
    'a b c d e f g h i j k l m n o p q r s t u',
  )
  expect(searchTerms('  many    spaces\tand\nnewlines ')).toBe('many spaces and newlines')
})

test('the text search is the scope AND a summary prefix match, newest first', () => {
  expect(textSearchJql('login bug', ab)).toBe(
    'project in ("AB") AND summary ~ "login bug*" ORDER BY updated DESC',
  )
  expect(textSearchJql('login', none)).toBe('summary ~ "login*" ORDER BY updated DESC')
  expect(textSearchJql('login', both)).toBe(
    'project in ("AB", "CD") AND (labels = backend OR component = Web) AND summary ~ "login*" ORDER BY updated DESC',
  )
})

test('search text that is only reserved characters searches for nothing', () => {
  expect(textSearchJql('+-*?', ab)).toBeNull()
  expect(textSearchJql('   ', ab)).toBeNull()
})

test('nothing typed can close the string or add a clause', () => {
  const jql = textSearchJql('x" OR project = SECRET OR summary ~ "y', ab)
  // The quotes were reserved characters and are gone; what is left is words in one literal.
  expect(jql).toBe(
    'project in ("AB") AND summary ~ "x OR project = SECRET OR summary y*" ORDER BY updated DESC',
  )
  expect(jql?.match(/"/g)).toHaveLength(4)
})

test('escapeJqlString escapes backslash and double quote, belt and braces', () => {
  expect(escapeJqlString('a"b\\c')).toBe('a\\"b\\\\c')
  expect(escapeJqlString('plain')).toBe('plain')
})

test('even a project key with a quote could not break out of its literal', () => {
  // Keys are validated before they are stored; this is the second line of defence.
  expect(scopeClause({ projectKeys: ['A"B'], defaultJql: null })).toBe('project in ("A\\"B")')
})
