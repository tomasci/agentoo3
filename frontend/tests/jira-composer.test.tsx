// The composer's Jira surface (features/sessions/components/composer.tsx): the
// `+` button's two shapes, the picker it opens, the tray's task tiles in each
// state, the stored-copy preview a saved tile opens, and when the send button
// shows.
//
//   - no Jira for the project: `+` is still the one-click file dialog, exactly
//     as tests/composer.test.tsx pins it (that file stays the authority on the
//     file path — here only that the Jira prop being absent changes nothing);
//   - Jira set up: `+` is a menu, "File…" opens the file dialog from inside its
//     own click handler, "Jira task…" opens the picker;
//   - task tiles: saving (spinner, can be stopped), failed (the message, can be
//     dismissed), saved (opens the stored copy, can be removed);
//   - send shows for an empty message once something finished is in the tray.
//
// Under a private `cimode` i18n instance so labels are their keys (see
// tests/composer.test.tsx). Only the three generated clients the picker and
// the preview read are mocked, through ./mock-module.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import i18next from 'i18next'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import type { AttachmentUpload } from '../src/features/sessions/hooks/use-session-files'
import { httpError, issue, taskFile } from './jira-fixtures'
import { mockModule } from './mock-module'

let listCalls: unknown[] = []
let textCalls: { id: string; fileId: string }[] = []
let textBody = { text: '# AB-1\n\nStored body of AB-1', truncated: false }

await mockModule('@/shared/api/generated/clients/listProjectJiraIssues', () => ({
  listProjectJiraIssues: async (opts: { query: unknown }) => {
    listCalls.push(opts.query)
    return { data: { issues: [issue('AB-1'), issue('AB-2')], nextCursor: null } }
  },
}))
await mockModule('@/shared/api/generated/clients/getProjectJiraIssue', () => ({
  getProjectJiraIssue: async (opts: { path: { key: string } }) => ({
    data: { ...issue(opts.path.key), issueUpdatedAt: null, markdown: `Live ${opts.path.key}` },
  }),
}))
await mockModule('@/shared/api/generated/clients/getSessionFileText', () => ({
  getSessionFileText: async (opts: { path: { id: string; fileId: string } }) => {
    textCalls.push({ ...opts.path })
    return { data: textBody }
  },
}))

const { Composer } = await import('../src/features/sessions/components/composer')

const cimode = i18next.createInstance()
await cimode.init({ lng: 'cimode', fallbackLng: 'cimode' })

type ComposerProps = Parameters<typeof Composer>[0]
type Attachments = ComposerProps['attachments']

let calls: {
  onSubmit: number
  onCancel: string[]
  onRemove: AttachmentUpload[]
  jiraAttach: string[][]
}

const task = (key: string, o: Partial<AttachmentUpload> = {}): AttachmentUpload => ({
  id: `t-${key}`,
  name: key,
  size: 0,
  mimeType: 'text/markdown',
  progress: 0,
  status: 'uploading',
  jiraKey: key,
  ...o,
})
const savedTask = (key: string, fileId = `f-${key}`): AttachmentUpload =>
  task(key, {
    status: 'done',
    progress: 100,
    name: `${key}.md`,
    serverFile: taskFile(key, fileId),
  })

const attachments = (o: Partial<Attachments> = {}): Attachments => ({
  uploads: [],
  usage: undefined,
  usagePending: false,
  usageError: null,
  pendingCount: 0,
  onAttach: () => {},
  onCancel: (id) => calls.onCancel.push(id),
  onRemove: (u) => calls.onRemove.push(u),
  ...o,
})
const withJira = (o: Partial<Attachments> = {}) =>
  attachments({ jira: { projectId: 'p1', onAttach: (keys) => calls.jiraAttach.push(keys) }, ...o })

const props = (o: Partial<ComposerProps> = {}): ComposerProps => ({
  sessionId: 's1',
  value: '',
  onChange: () => {},
  onSubmit: () => {
    calls.onSubmit++
  },
  mode: 'raw',
  onModeChange: () => {},
  turnMode: 'code',
  onTurnModeChange: () => {},
  sending: false,
  canSend: true,
  queueLine: '',
  error: null,
  attachments: attachments(),
  ...o,
})

let container: HTMLDivElement
let root: Root | null = null
let client: QueryClient

const settle = async (ms = 20) => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms))
  })
}

async function mount(p: ComposerProps) {
  container = document.createElement('div')
  document.body.append(container)
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  root = createRoot(container)
  await act(async () => {
    root?.render(
      <I18nextProvider i18n={cimode}>
        <QueryClientProvider client={client}>
          <Composer {...p} />
        </QueryClientProvider>
      </I18nextProvider>,
    )
  })
  await settle()
}

beforeEach(() => {
  calls = { onSubmit: 0, onCancel: [], onRemove: [], jiraAttach: [] }
  listCalls = []
  textCalls = []
  textBody = { text: '# AB-1\n\nStored body of AB-1', truncated: false }
})

afterEach(async () => {
  await act(async () => {
    root?.unmount()
  })
  root = null
  container?.remove()
  client?.clear()
  document.body.replaceChildren()
})

const q = <T extends Element = HTMLElement>(sel: string) => document.body.querySelector<T>(sel)
const byLabel = (label: string) => q<HTMLButtonElement>(`[aria-label="${label}"]`)
const menuItems = () => [...document.body.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')]
const menuItem = (label: string) => menuItems().find((el) => el.textContent?.includes(label))
const fileInput = () => {
  const input = q<HTMLInputElement>('input[type="file"]')
  if (!input) throw new Error('no file input')
  return input
}
const tile = (key: string) => q(`[data-jira-key="${key}"]`)

const ATTACH = 'sessions.attachments.attach'
const ATTACH_MENU = 'sessions.attachments.attachMenu'

// --- `+` -----------------------------------------------------------------------

test('without Jira, + is the one-click file button: no menu, and it clicks the hidden file input', async () => {
  await mount(props())
  let clicks = 0
  fileInput().click = () => {
    clicks++
  }

  expect(byLabel(ATTACH_MENU)).toBeNull()
  await act(async () => {
    byLabel(ATTACH)?.click()
  })

  expect(clicks).toBe(1)
  expect(q('[role="menu"]')).toBeNull()
})

test('with Jira, + opens a menu of File… and Jira task…, and does not open the file dialog by itself', async () => {
  await mount(props({ attachments: withJira() }))
  let clicks = 0
  fileInput().click = () => {
    clicks++
  }

  expect(byLabel(ATTACH)).toBeNull()
  await act(async () => {
    byLabel(ATTACH_MENU)?.click()
  })

  expect(menuItems().map((el) => el.textContent)).toEqual([
    'sessions.attachments.menuFile',
    'sessions.attachments.menuJira',
  ])
  expect(clicks).toBe(0)
})

test('the menu keeps the + button\'s own slot, label and tooltip target', async () => {
  await mount(props({ attachments: withJira() }))

  const trigger = byLabel(ATTACH_MENU)
  expect(trigger?.getAttribute('data-slot')).toBe('button')
  expect(trigger?.getAttribute('aria-haspopup')).toBe('menu')
})

test('File… clicks the hidden file input synchronously inside its own click, so the browser allows the dialog', async () => {
  await mount(props({ attachments: withJira() }))
  let clicks = 0
  fileInput().click = () => {
    clicks++
  }
  await act(async () => {
    byLabel(ATTACH_MENU)?.click()
  })
  const item = menuItem('menuFile')
  if (!item) throw new Error('no File… item')

  // Not `await act(async …)`: nothing may happen between the click and the
  // input being clicked — a handler that deferred it would not have run yet.
  act(() => {
    item.click()
  })

  expect(clicks).toBe(1)
})

test('Jira task… opens the picker over the composer, on that project', async () => {
  await mount(props({ attachments: withJira() }))
  expect(q('[data-slot="dialog-content"]')).toBeNull()
  await act(async () => {
    byLabel(ATTACH_MENU)?.click()
  })
  await act(async () => {
    menuItem('menuJira')?.click()
  })
  await settle()

  const dialog = q('[data-slot="dialog-content"]')
  expect(dialog?.textContent).toContain('jira.picker.title')
  expect(listCalls).toEqual([{ tab: 'mine', limit: 25 }])
  expect(document.body.querySelectorAll('[role="option"]')).toHaveLength(2)
})

test('the picker marks a task already waiting in the tray, and not a failed one', async () => {
  await mount(
    props({
      attachments: withJira({
        uploads: [savedTask('AB-1'), task('AB-2', { status: 'error', error: new Error('nope') })],
      }),
    }),
  )
  await act(async () => {
    byLabel(ATTACH_MENU)?.click()
  })
  await act(async () => {
    menuItem('menuJira')?.click()
  })
  await settle()

  const options = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')]
  const byKey = (key: string) => options.find((o) => o.dataset.key === key)
  expect(byKey('AB-1')?.textContent).toContain('jira.picker.waiting')
  expect(byKey('AB-2')?.textContent).not.toContain('jira.picker.waiting')
})

test('Attach in the picker hands the keys to the page and closes the dialog', async () => {
  await mount(props({ attachments: withJira() }))
  await act(async () => {
    byLabel(ATTACH_MENU)?.click()
  })
  await act(async () => {
    menuItem('menuJira')?.click()
  })
  await settle()

  await act(async () => {
    document.body.querySelector<HTMLElement>('[role="option"][data-key="AB-2"]')?.click()
  })
  await act(async () => {
    ;[...document.body.querySelectorAll('button')]
      .find((b) => b.textContent === 'jira.picker.attachCount')
      ?.click()
  })
  await settle()

  expect(calls.jiraAttach).toEqual([['AB-2']])
  expect(q('[data-slot="dialog-content"]')).toBeNull()
})

// --- tray tiles ----------------------------------------------------------------

test('a task being saved is a Jira tile with a spinner; its × stops it', async () => {
  await mount(props({ attachments: attachments({ uploads: [task('AB-1')], pendingCount: 1 }) }))

  const el = tile('AB-1')
  expect(el?.textContent).toContain('AB-1')
  expect(el?.textContent).toContain('jira.chip.saving')
  expect(el?.querySelector('[data-slot="spinner"]')).not.toBeNull()
  expect(el?.getAttribute('data-state')).toBe('uploading')
  expect(q('[data-slot="attachment-trigger"]')).toBeNull()

  await act(async () => {
    byLabel('jira.chip.cancel')?.click()
  })
  expect(calls.onCancel).toEqual(['t-AB-1'])
})

test('a task that failed to save shows the server\'s message; its × dismisses it', async () => {
  const failed = task('AB-1', {
    status: 'error',
    error: httpError(502, { error: 'Jira rejected the API token' }),
  })
  await mount(props({ attachments: attachments({ uploads: [failed] }) }))

  const el = tile('AB-1')
  expect(el?.getAttribute('data-state')).toBe('error')
  expect(el?.textContent).toContain('Jira rejected the API token')

  await act(async () => {
    byLabel('jira.chip.remove')?.click()
  })
  expect(calls.onRemove).toEqual([failed])
})

test('a saved task shows its key, summary and status, and its × removes it from the session', async () => {
  const saved = savedTask('AB-1')
  await mount(props({ attachments: attachments({ uploads: [saved] }) }))

  const el = tile('AB-1')
  expect(el?.getAttribute('data-state')).toBe('done')
  expect(el?.textContent).toContain('AB-1')
  expect(el?.textContent).toContain('Summary of AB-1')
  expect(el?.textContent).toContain('In Progress')
  // Not the file tile: no file extension line, no download.
  expect(el?.textContent).not.toContain('MD')

  await act(async () => {
    byLabel('jira.chip.remove')?.click()
  })
  expect(calls.onRemove).toEqual([saved])
})

test('clicking a saved task opens the stored copy in a sheet, read through the session file route', async () => {
  await mount(props({ attachments: attachments({ uploads: [savedTask('AB-1', 'f-1')] }) }))
  expect(q('[data-slot="sheet-content"]')).toBeNull()
  expect(textCalls).toEqual([])

  await act(async () => {
    byLabel('jira.chip.preview')?.click()
  })
  await settle()

  const sheet = q('[data-slot="sheet-content"]')
  expect(sheet).not.toBeNull()
  expect(textCalls).toEqual([{ id: 's1', fileId: 'f-1' }])
  expect(sheet?.textContent).toContain('Stored body of AB-1')
  expect(sheet?.textContent).toContain('Summary of AB-1')
  // A stored copy says it is one, and when it was taken.
  expect(sheet?.textContent).toContain('jira.preview.attachedOn')
  const link = sheet?.querySelector('a')
  expect(link?.getAttribute('href')).toBe('https://acme.atlassian.net/browse/AB-1')
  expect(link?.getAttribute('target')).toBe('_blank')
})

test('a stored copy longer than the preview cap says so under the text', async () => {
  textBody = { text: 'Some of it', truncated: true }
  await mount(props({ attachments: attachments({ uploads: [savedTask('AB-1')] }) }))
  await act(async () => {
    byLabel('jira.chip.preview')?.click()
  })
  await settle()

  expect(q('[data-slot="sheet-content"]')?.textContent).toContain('jira.preview.truncated')
})

// --- send ----------------------------------------------------------------------

const sendButton = () => byLabel('sessions.send')

test('an empty message has no send button — until something finished is in the tray', async () => {
  await mount(props())
  expect(sendButton()).toBeNull()

  await act(async () => {
    root?.render(
      <I18nextProvider i18n={cimode}>
        <QueryClientProvider client={client}>
          <Composer {...props({ attachments: attachments({ uploads: [savedTask('AB-1')] }) })} />
        </QueryClientProvider>
      </I18nextProvider>,
    )
  })
  expect(sendButton()).not.toBeNull()
})

test('a tray with only a task still being saved does not make send appear', async () => {
  await mount(props({ attachments: attachments({ uploads: [task('AB-1')], pendingCount: 1 }) }))
  expect(sendButton()).toBeNull()
})

test('a tray with only a failed task does not make send appear', async () => {
  const failed = task('AB-1', { status: 'error', error: new Error('x') })
  await mount(props({ attachments: attachments({ uploads: [failed] }) }))
  expect(sendButton()).toBeNull()
})
