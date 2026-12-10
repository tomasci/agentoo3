// The small pure pieces of features/jira: how the "Jira projects" field is
// parsed into the list that is saved, how a failed request is told apart by
// what to do about it, and which colour a status category gets.

import { expect, test } from 'bun:test'
import { errorStatus, jiraFailureKind, serverErrorMessage } from '../src/features/jira/lib/errors'
import {
  formatProjectKeys,
  isProjectKey,
  MAX_PROJECT_KEYS,
  parseProjectKeys,
} from '../src/features/jira/lib/project-keys'
import { STATUS_MUTED, STATUS_TONE } from '../src/features/jira/lib/status'
import { projectJiraFormSchema } from '../src/features/jira/model/project-jira-form.schema'
import { httpError } from './jira-fixtures'

// --- the keys field ----------------------------------------------------------------

test('keys split on commas, semicolons and any whitespace, mixed', () => {
  expect(parseProjectKeys('AB, PLAT;WEB  OPS\n\tDOC')).toEqual(['AB', 'PLAT', 'WEB', 'OPS', 'DOC'])
})

test('keys are upper-cased and de-duplicated, in the order first typed', () => {
  expect(parseProjectKeys('ab plat AB Plat c_1')).toEqual(['AB', 'PLAT', 'C_1'])
})

test('an empty or all-separator field is no keys, meaning every project on the site', () => {
  expect(parseProjectKeys('')).toEqual([])
  expect(parseProjectKeys(' ,;  ')).toEqual([])
})

test('a project key is a letter, then letters, digits or underscores', () => {
  for (const ok of ['A', 'AB', 'PLAT2', 'A_B', 'X'.repeat(50)]) expect(isProjectKey(ok)).toBe(true)
  for (const bad of ['', '1AB', '_AB', 'A-B', 'ab', 'A B', 'X'.repeat(51)]) {
    expect(isProjectKey(bad)).toBe(false)
  }
})

test('the stored list is shown back comma-separated', () => {
  expect(formatProjectKeys(['AB', 'PLAT'])).toBe('AB, PLAT')
  expect(formatProjectKeys([])).toBe('')
})

// --- the project form's own rules -------------------------------------------------------

const form = (
  o: Partial<{
    connectionId: string
    projectKeys: string
    defaultJql: string
    agentChanges: boolean
    agentInstructions: string
  }>,
) =>
  projectJiraFormSchema.safeParse({
    connectionId: 'c1',
    projectKeys: '',
    defaultJql: '',
    agentChanges: true,
    agentInstructions: '',
    ...o,
  })
const message = (result: ReturnType<typeof form>) =>
  result.success ? null : result.error.issues.map((i) => i.message)

test('the form accepts good keys and an ordinary filter', () => {
  expect(form({ projectKeys: 'ab, PLAT', defaultJql: 'labels = backend' }).success).toBe(true)
  expect(form({}).success).toBe(true)
})

test('a malformed key is refused, naming the rule', () => {
  expect(message(form({ projectKeys: 'ab 1x' }))).toEqual(['jira.errors.projectKeyInvalid'])
})

test('more than the cap of keys is refused', () => {
  const many = Array.from({ length: MAX_PROJECT_KEYS + 1 }, (_, i) => `K${i}`).join(' ')
  expect(message(form({ projectKeys: many }))).toEqual(['jira.errors.projectKeysTooMany'])
})

test('ORDER BY in the filter is refused, in any case and spacing', () => {
  for (const jql of ['project = AB order by created', 'ORDER   BY key', 'a = 1\nOrder By x']) {
    expect(message(form({ defaultJql: jql }))).toEqual(['jira.errors.jqlOrderBy'])
  }
  // A word that merely contains it is fine.
  expect(form({ defaultJql: 'summary ~ "border by hand"' }).success).toBe(true)
})

test('a filter over the cap is refused', () => {
  expect(message(form({ defaultJql: 'x'.repeat(2001) }))).toEqual(['jira.errors.jqlTooLong'])
})

test('the instructions for the agent are held to the server’s limit', () => {
  expect(form({ agentInstructions: 'x'.repeat(4000), agentChanges: false }).success).toBe(true)
  expect(message(form({ agentInstructions: 'x'.repeat(4001) }))).toEqual([
    'jira.errors.instructionsTooLong',
  ])
})

// --- failures --------------------------------------------------------------------------------

test('the HTTP status comes off the generated client\'s error and off an axios error alike', () => {
  expect(errorStatus({ status: 409 })).toBe(409)
  expect(errorStatus(httpError(502, {}))).toBe(502)
  expect(errorStatus(new Error('network down'))).toBeUndefined()
  expect(errorStatus(undefined)).toBeUndefined()
})

test('the four causes the API documents are told apart', () => {
  expect(jiraFailureKind({ status: 409 })).toBe('notConfigured')
  expect(jiraFailureKind({ status: 502 })).toBe('rejected')
  expect(jiraFailureKind({ status: 503 })).toBe('unreachable')
  expect(jiraFailureKind({ status: 500 })).toBe('other')
  expect(jiraFailureKind(new Error('network down'))).toBe('other')
})

test('the server\'s own message is read from the body, and only from there', () => {
  expect(serverErrorMessage(httpError(502, { error: 'Jira rejected the API token' }))).toBe(
    'Jira rejected the API token',
  )
  expect(serverErrorMessage({ data: { error: 'from data' } })).toBe('from data')
  expect(serverErrorMessage(httpError(502, {}))).toBeNull()
  expect(serverErrorMessage(httpError(502, { error: '' }))).toBeNull()
  expect(serverErrorMessage(new Error('Request failed with status 502'))).toBeNull()
})

// --- status colours --------------------------------------------------------------------------------

test('a status category is coloured by what it means: to do grey, in progress accent, done success', () => {
  expect(STATUS_TONE).toEqual({
    new: 'neutral',
    indeterminate: 'accent',
    done: 'success',
    unknown: 'neutral',
  })
  // Only an uncategorised status also gets muted text, to tell it from "to do".
  expect(STATUS_MUTED).toEqual({ new: false, indeterminate: false, done: false, unknown: true })
})
