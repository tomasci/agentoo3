// What the agent did in Jira, under the turn that did it
// (features/jira/components/jira-turn-actions.tsx, placed by lib/turns.ts
// buildFeed): the tasks it opened as chips, a card per change, and a draft's
// Send / Edit / Discard — each button one request, as the person, with the
// card showing what came back. The feed placement is a pure function, pinned
// here too; the cards run under a private `cimode` i18n instance, so every
// assertion on text is on a translation key.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import i18next from 'i18next'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import type { SessionMessage } from '../src/features/sessions/hooks/use-sessions'
import { buildTranscript } from '../src/features/sessions/lib/transcript'
import { buildFeed } from '../src/features/sessions/lib/turns'
import type { JiraAction } from '../src/shared/api/generated/types/JiraAction'
import { mockModule } from './mock-module'

const SESSION = 's1'

let sends: { actionId: string; body: unknown }[] = []
let discards: string[] = []
let revisions: { actionId: string; request: Record<string, unknown> }[] = []
let sendFailure: unknown = null

const action = (o: Partial<JiraAction> & Pick<JiraAction, 'id' | 'kind' | 'state'>): JiraAction => ({
  sessionId: SESSION,
  turnId: 't1',
  request: {},
  result: null,
  context: null,
  error: null,
  sentBy: null,
  createdAt: '2026-12-10T10:00:00.000Z',
  updatedAt: '2026-12-10T10:00:00.000Z',
  doneAt: null,
  ...o,
})

await mockModule('@/shared/api/generated/clients/sendSessionJiraDraft', () => ({
  sendSessionJiraDraft: async (opts: { path: { id: string; actionId: string }; body: unknown }) => {
    sends.push({ actionId: opts.path.actionId, body: opts.body })
    if (sendFailure) throw sendFailure
    return {
      data: action({
        id: opts.path.actionId,
        kind: 'comment',
        state: 'done',
        sentBy: 'user',
        request: { kind: 'comment', key: 'AB-1', body: 'Sent' },
        result: {
          key: 'AB-1',
          url: 'https://acme.atlassian.net/browse/AB-1',
          summary: 'Login fails',
          status: 'In Progress',
          statusCategory: 'indeterminate',
          commentId: '10',
          commentUrl: 'https://acme.atlassian.net/browse/AB-1?focusedCommentId=10',
          fileId: 'f-9',
        },
      }),
    }
  },
}))
await mockModule('@/shared/api/generated/clients/discardSessionJiraDraft', () => ({
  discardSessionJiraDraft: async (opts: { path: { id: string; actionId: string } }) => {
    discards.push(opts.path.actionId)
    return { data: action({ id: opts.path.actionId, kind: 'comment', state: 'discarded' }) }
  },
}))
await mockModule('@/shared/api/generated/clients/reviseSessionJiraDraft', () => ({
  reviseSessionJiraDraft: async (opts: {
    path: { id: string; actionId: string }
    body: { request: Record<string, unknown> }
  }) => {
    revisions.push({ actionId: opts.path.actionId, request: opts.body.request })
    return {
      data: action({ id: opts.path.actionId, kind: 'create', state: 'draft', request: opts.body.request }),
    }
  },
}))
await mockModule('@/shared/api/generated/clients/listSessionJiraActions', () => ({
  listSessionJiraActions: async () => ({ data: { actions: [] } }),
}))
await mockModule('@/shared/api/generated/clients/getApiSessionsIdFiles', () => ({
  getApiSessionsIdFiles: async () => ({
    data: { files: [], usage: { fileCount: 0, sizeBytes: 0, maxFiles: 20, maxSessionBytes: 0 } },
  }),
}))

const { JiraTurnActions } = await import('../src/features/jira/components/jira-turn-actions')

const cimode = i18next.createInstance()
await cimode.init({ lng: 'cimode', fallbackLng: 'cimode' })

let container: HTMLDivElement
let root: Root
let client: QueryClient

async function mount(actions: JiraAction[]) {
  container = document.createElement('div')
  document.body.append(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  root = createRoot(container)
  await act(async () => {
    root.render(
      <I18nextProvider i18n={cimode}>
        <QueryClientProvider client={client}>
          <JiraTurnActions sessionId={SESSION} actions={actions} />
        </QueryClientProvider>
      </I18nextProvider>,
    )
  })
}

const settle = async (ms = 20) => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}

const card = (id: string) => container.querySelector<HTMLElement>(`[data-jira-action="${id}"]`)
const button = (scope: HTMLElement | null, label: string) =>
  [...(scope?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === label) ?? null
const click = async (el: HTMLElement | null) => {
  if (!el) throw new Error('nothing to click')
  await act(async () => {
    el.click()
  })
  await settle()
}
const typeInto = async (el: HTMLInputElement | HTMLTextAreaElement | null, value: string) => {
  if (!el) throw new Error('no field')
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set
  await act(async () => {
    setter?.call(el, value)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

beforeEach(() => {
  sends = []
  discards = []
  revisions = []
  sendFailure = null
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
  client.clear()
  document.body.replaceChildren()
})

const createDraft = action({
  id: 'd-create',
  kind: 'create',
  state: 'draft',
  request: {
    kind: 'create',
    project: 'AB',
    issueType: 'Bug',
    summary: 'Saving a profile crashes',
    description: '## Steps\n\n1. Save',
    assignee: 'acct-2',
    priority: 'High',
    labels: ['backend'],
  },
  context: { target: null, assigneeName: 'Maksym Shmalii' },
})

const commentDraft = (id: string, key = 'AB-1') =>
  action({
    id,
    kind: 'comment',
    state: 'draft',
    request: { kind: 'comment', key, body: `Report for **${key}**` },
    context: {
      target: { key, summary: 'Login fails', status: 'In Progress', statusCategory: 'indeterminate' },
    },
  })

test('a new task’s draft shows what will be created, by name, with Send, Edit and Discard', async () => {
  await mount([createDraft])
  const el = card('d-create')
  expect(el?.getAttribute('data-state')).toBe('draft')
  expect(el?.querySelector('h4')?.textContent).toBe('jira.actions.createDraft')
  expect(el?.textContent).toContain('Saving a profile crashes')
  expect(el?.textContent).toContain('jira.actions.assignee')
  // The description is rendered, not shown as Markdown source.
  expect(el?.querySelector('h2')?.textContent).toBe('Steps')
  expect(button(el, 'jira.actions.sendCreate')).not.toBeNull()
  expect(button(el, 'jira.actions.edit')).not.toBeNull()
  expect(button(el, 'jira.actions.discard')).not.toBeNull()
  // Said once, under the drafts.
  expect(container.textContent).toContain('jira.actions.mark')
})

test('Send sends it as the person, and the card turns into what Jira has', async () => {
  await mount([commentDraft('d-1')])
  await click(button(card('d-1'), 'jira.actions.sendComment'))
  expect(sends).toEqual([{ actionId: 'd-1', body: { actor: 'user' } }])
})

test('a send Jira refuses says so on the card', async () => {
  sendFailure = Object.assign(new Error('x'), {
    response: { data: { error: 'Jira refused the change: summary: too long' } },
  })
  await mount([commentDraft('d-1')])
  await click(button(card('d-1'), 'jira.actions.sendComment'))
  expect(card('d-1')?.querySelector('[role="alert"], [data-slot="alert"]')).not.toBeNull()
})

test('the last failed send is shown on a draft that kept its reason', async () => {
  await mount([{ ...commentDraft('d-1'), error: 'Jira did not allow this' }])
  expect(card('d-1')?.textContent).toContain('jira.actions.lastError')
})

test('Edit opens the draft’s text, and Save sends the whole request with the change', async () => {
  await mount([createDraft])
  await click(button(card('d-create'), 'jira.actions.edit'))
  const summary = container.querySelector<HTMLInputElement>('#jira-draft-d-create-summary')
  const text = container.querySelector<HTMLTextAreaElement>('#jira-draft-d-create-text')
  expect(summary?.value).toBe('Saving a profile crashes')
  expect(text?.value).toBe('## Steps\n\n1. Save')
  await typeInto(summary, 'Saving a profile crashes on Safari')
  await typeInto(text, '## Steps\n\n1. Open Safari\n2. Save')
  await click(button(card('d-create'), 'jira.actions.save'))
  expect(revisions).toEqual([
    {
      actionId: 'd-create',
      request: {
        kind: 'create',
        project: 'AB',
        issueType: 'Bug',
        summary: 'Saving a profile crashes on Safari',
        description: '## Steps\n\n1. Open Safari\n2. Save',
        assignee: 'acct-2',
        priority: 'High',
        labels: ['backend'],
      },
    },
  ])
})

test('Discard discards, and a discarded draft is drawn as such with nothing to press', async () => {
  await mount([commentDraft('d-1')])
  await click(button(card('d-1'), 'jira.actions.discard'))
  expect(discards).toEqual(['d-1'])

  await act(async () => {
    root.unmount()
  })
  container.remove()
  await mount([{ ...commentDraft('d-2'), state: 'discarded' }])
  const el = card('d-2')
  expect(el?.textContent).toContain('jira.actions.discardedBadge')
  expect(el?.querySelectorAll('button')).toHaveLength(0)
})

test('several drafts in a turn can be sent with one button, one after another', async () => {
  await mount([commentDraft('d-1'), commentDraft('d-2', 'AB-2')])
  const all = button(container, 'jira.actions.sendAll')
  expect(all).not.toBeNull()
  await click(all)
  await settle(50)
  expect(sends.map((s) => s.actionId)).toEqual(['d-1', 'd-2'])
})

test('changes made at once read as what happened, with a link to Jira', async () => {
  await mount([
    action({
      id: 'a-move',
      kind: 'transition',
      state: 'done',
      sentBy: 'agent',
      request: { kind: 'transition', key: 'AB-1', to: 'ready for qa' },
      result: {
        key: 'AB-1',
        url: 'https://acme.atlassian.net/browse/AB-1',
        summary: 'Login fails',
        status: 'Ready for QA',
        statusCategory: 'indeterminate',
        fromStatus: 'In Progress',
        fileId: 'f-1',
      },
      context: {
        target: { key: 'AB-1', summary: 'Login fails', status: 'In Progress', statusCategory: 'indeterminate' },
      },
    }),
    action({
      id: 'a-assign',
      kind: 'assign',
      state: 'done',
      sentBy: 'agent',
      request: { kind: 'assign', key: 'AB-2', assignee: 'acct-2' },
      result: {
        key: 'AB-2',
        url: 'https://acme.atlassian.net/browse/AB-2',
        summary: 'Other',
        status: 'To Do',
        statusCategory: 'new',
        assigneeBefore: null,
        assigneeAfter: 'Maksym Shmalii',
        fileId: 'f-2',
      },
    }),
  ])
  const move = card('a-move')
  expect(move?.querySelector('h4')?.textContent).toBe('jira.actions.moved')
  expect(move?.textContent).toContain('In Progress → Ready for QA')
  expect(move?.querySelector('a')?.getAttribute('href')).toBe('https://acme.atlassian.net/browse/AB-1')
  expect(move?.querySelectorAll('button')).toHaveLength(0)
  const assign = card('a-assign')
  expect(assign?.querySelector('h4')?.textContent).toBe('jira.actions.assigned')
  expect(assign?.textContent).toContain('jira.actions.nobody → Maksym Shmalii')
})

test('tasks the agent opened are chips with the same preview as attached ones', async () => {
  await mount([
    action({
      id: 'o-1',
      kind: 'open',
      state: 'done',
      request: { kind: 'open', key: 'AB-1' },
      result: {
        key: 'AB-1',
        url: 'https://acme.atlassian.net/browse/AB-1',
        summary: 'Login fails',
        status: 'In Progress',
        statusCategory: 'indeterminate',
        fileId: 'f-1',
      },
    }),
  ])
  expect(container.textContent).toContain('jira.actions.opened')
  const chip = container.querySelector('[data-jira-key="AB-1"]')
  expect(chip?.textContent).toContain('Login fails')
  expect(chip?.querySelector('[data-slot="attachment-trigger"]')).not.toBeNull()
  expect(container.querySelector('[data-jira-action]')).toBeNull()
})

// --- where they go in the feed -----------------------------------------------------

let n = 0
const msg = (o: Partial<SessionMessage> & { type: string }): SessionMessage =>
  ({
    id: `m${n}`,
    sessionId: SESSION,
    seq: n++,
    parentToolUseId: null,
    title: null,
    turnId: null,
    pending: false,
    payload: {},
    files: [],
    createdAt: new Date(Date.parse('2026-12-10T10:00:00Z') + n * 1000).toISOString(),
    ...o,
  }) as SessionMessage

const assistant = (content: unknown[], turnId: string, id?: string) =>
  msg({
    ...(id && { id }),
    type: 'assistant',
    turnId,
    title: 'orchestrator: working',
    payload: { message: { model: 'claude-test', content } },
  })

test('a turn that did something in Jira gets its Jira item right after its answer', () => {
  n = 0
  const messages = [
    msg({ id: 't1', type: 'prompt', payload: { text: 'create a task' } }),
    assistant(
      [{ type: 'tool_use', id: 'u1', name: 'mcp__agentoo-jira__create_task', input: {} }],
      't1',
    ),
    msg({
      type: 'user',
      turnId: 't1',
      payload: {
        message: { content: [{ type: 'tool_result', tool_use_id: 'u1', content: 'Saved as draft' }] },
      },
    }),
    assistant([{ type: 'text', text: 'The draft is ready.' }], 't1', 'a1'),
    msg({ type: 'result', turnId: 't1', title: 'Turn complete', payload: { subtype: 'success' } }),
    msg({ id: 't2', type: 'prompt', payload: { text: 'thanks' } }),
    assistant([{ type: 'text', text: 'You are welcome.' }], 't2', 'a2'),
    msg({ type: 'result', turnId: 't2', title: 'Turn complete', payload: { subtype: 'success' } }),
  ]
  const ended = (id: string) => ({
    id,
    promptSeq: 0,
    startedAt: '2026-12-10T10:00:00.000Z',
    endedAt: '2026-12-10T10:05:00.000Z',
    outcome: 'completed' as const,
    detail: null,
  })
  const feed = buildFeed({
    messages,
    nodes: buildTranscript(messages),
    turns: [ended('t1'), ended('t2')],
    sessionStatus: 'completed',
    workingDir: null,
    jiraTurns: new Set(['t1']),
  })
  const shape = feed.map((item) =>
    item.kind === 'node'
      ? `${item.node.kind}:${item.node.id}`
      : item.kind === 'jira'
        ? `jira:${item.turnId}`
        : item.kind === 'block'
          ? `block:${item.block.id}`
          : item.kind,
  )
  expect(shape).toEqual(['prompt:t1', 'block:t1', 'answer:a1', 'jira:t1', 'prompt:t2', 'answer:a2'])
})
