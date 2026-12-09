// A Jira task under a sent message (features/sessions/components/transcript.tsx,
// `PromptAttachments`): a file whose link carries `origin.kind === 'jira'`
// renders as the Jira chip — key, summary, status — instead of a download tile,
// opens the stored copy in a sheet, and when the file is gone says which task
// it was instead of the generic "file removed". Plain files beside it are
// untouched (tests/transcript-attachments.test.tsx is the authority on those).
//
// Under a private `cimode` i18n instance (see that file for why) with one
// mocked client, `getSessionFileText`, which the sheet reads the stored copy
// through.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import i18next from 'i18next'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { origin } from './jira-fixtures'
import { mockModule } from './mock-module'

let textCalls: { id: string; fileId: string }[] = []

await mockModule('@/shared/api/generated/clients/getSessionFileText', () => ({
  getSessionFileText: async (opts: { path: { id: string; fileId: string } }) => {
    textCalls.push({ ...opts.path })
    return {
      data: {
        text: '# AB-1\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nStored body of AB-1',
        truncated: false,
      },
    }
  },
}))

const { Transcript } = await import('../src/features/sessions/components/transcript')

const cimode = i18next.createInstance()
await cimode.init({ lng: 'cimode', fallbackLng: 'cimode' })

type M = Parameters<typeof Transcript>[0]['messages'][number]
type MessageFile = M['files'][number]

const file = (o: Partial<MessageFile> & { id: string | null }): MessageFile => ({
  originalFilename: null,
  mimeType: null,
  sizeBytes: null,
  status: null,
  origin: null,
  ...o,
})

const taskLink = (key: string, id: string | null, o: Partial<MessageFile> = {}): MessageFile =>
  file({
    id,
    originalFilename: `${key}.md`,
    mimeType: 'text/markdown',
    sizeBytes: 900,
    status: id === null ? null : 'ready',
    origin: origin(key),
    ...o,
  })

let n = 0
const promptMessage = (files: MessageFile[], text = 'look at this'): M =>
  ({
    id: `msg-${n++}`,
    sessionId: 's1',
    seq: n,
    type: 'prompt',
    parentToolUseId: null,
    title: null,
    pending: false,
    payload: { text },
    files,
    createdAt: '2026-09-04T10:00:00.000Z',
  }) as M

let container: HTMLDivElement
let root: Root
let client: QueryClient

async function mount(files: MessageFile[], text?: string) {
  container = document.createElement('div')
  document.body.append(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  root = createRoot(container)
  await act(async () => {
    root.render(
      <I18nextProvider i18n={cimode}>
        <QueryClientProvider client={client}>
          <Transcript messages={[promptMessage(files, text)]} sessionId="s1" />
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

beforeEach(() => {
  textCalls = []
})

afterEach(async () => {
  await act(async () => {
    root.unmount()
  })
  container.remove()
  client.clear()
  document.body.replaceChildren()
})

const chip = (key: string) => container.querySelector<HTMLElement>(`[data-jira-key="${key}"]`)

test('a file whose link has a Jira origin renders as a Jira chip: key, summary and status, not a download tile', async () => {
  await mount([taskLink('AB-1', 'f-1')])

  const el = chip('AB-1')
  expect(el).not.toBeNull()
  expect(el?.getAttribute('data-state')).toBe('done')
  expect(el?.textContent).toContain('AB-1')
  expect(el?.textContent).toContain('Summary of AB-1')
  expect(el?.textContent).toContain('In Progress')
  expect(container.querySelector('a[download]')).toBeNull()
  expect(container.querySelector('img')).toBeNull()
})

test('the chip is a button that opens the stored copy; nothing is read until it is clicked', async () => {
  await mount([taskLink('AB-1', 'f-1')])
  expect(textCalls).toEqual([])
  expect(document.body.querySelector('[data-slot="sheet-content"]')).toBeNull()

  const trigger = chip('AB-1')?.querySelector<HTMLButtonElement>('[data-slot="attachment-trigger"]')
  expect(trigger?.getAttribute('aria-label')).toBe('jira.chip.preview')
  await act(async () => {
    trigger?.click()
  })
  await settle()

  const sheet = document.body.querySelector('[data-slot="sheet-content"]')
  expect(sheet).not.toBeNull()
  expect(textCalls).toEqual([{ id: 's1', fileId: 'f-1' }])
  expect(sheet?.textContent).toContain('Stored body of AB-1')
  // The same Markdown renderer as everywhere else: a GFM table becomes one.
  expect(sheet?.querySelector('table')).not.toBeNull()
  expect(sheet?.textContent).toContain('jira.preview.attachedOn')
  const open = [...(sheet?.querySelectorAll('a') ?? [])].find((a) =>
    a.getAttribute('href')?.includes('/browse/AB-1'),
  )
  expect(open?.getAttribute('target')).toBe('_blank')
  expect(open?.getAttribute('rel')).toContain('noreferrer')
})

test('the sheet closes again and the chip stays', async () => {
  await mount([taskLink('AB-1', 'f-1')])
  await act(async () => {
    chip('AB-1')?.querySelector<HTMLButtonElement>('[data-slot="attachment-trigger"]')?.click()
  })
  await settle()

  await act(async () => {
    document.body.querySelector<HTMLButtonElement>('[data-slot="sheet-close"]')?.click()
  })
  await settle(300)

  expect(document.body.querySelector('[data-slot="sheet-content"]')).toBeNull()
  expect(chip('AB-1')).not.toBeNull()
})

test('a task whose file is gone (id: null) says which task it was, disabled, as removed', async () => {
  await mount([taskLink('AB-1', null)])

  const el = chip('AB-1')
  expect(el).not.toBeNull()
  expect(el?.getAttribute('data-state')).toBe('idle')
  expect(el?.textContent).toContain('AB-1')
  expect(el?.textContent).toContain('sessions.attachments.removed')
  expect(el?.querySelector('[data-slot="attachment-trigger"]')).toBeNull()
  expect(el?.querySelector('button')).toBeNull()
})

test('a task whose file is no longer ready is shown as removed too, never opened', async () => {
  await mount([taskLink('AB-1', 'f-1', { status: 'missing' })])

  expect(chip('AB-1')?.getAttribute('data-state')).toBe('idle')
  expect(chip('AB-1')?.textContent).toContain('sessions.attachments.removed')
  expect(chip('AB-1')?.querySelector('[data-slot="attachment-trigger"]')).toBeNull()
})

test('a message with only a task and no text still shows the chip', async () => {
  await mount([taskLink('AB-1', 'f-1')], '')

  expect(chip('AB-1')).not.toBeNull()
})

test('plain files beside a task are unchanged: a download chip, and no Jira chip for it', async () => {
  await mount([
    file({ id: 'doc-1', originalFilename: 'notes.txt', mimeType: 'text/plain', sizeBytes: 42, status: 'ready' }),
    taskLink('AB-1', 'f-1'),
    file({ id: null, originalFilename: 'wiped.png' }),
  ])

  const link = container.querySelector('a[download]')
  expect(link?.getAttribute('href')).toBe('/api/sessions/s1/files/doc-1')
  expect(container.querySelectorAll('[data-jira-key]')).toHaveLength(1)
  expect(container.textContent).toContain('sessions.attachments.removed')
})

test('several tasks on one message each get their own chip', async () => {
  await mount([taskLink('AB-1', 'f-1'), taskLink('AB-2', 'f-2')])

  expect([...container.querySelectorAll('[data-jira-key]')].map((el) => el.getAttribute('data-jira-key'))).toEqual([
    'AB-1',
    'AB-2',
  ])
})
