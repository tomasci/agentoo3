// The composer's Jira surface (features/sessions/components/composer.tsx): the
// `+` button's two shapes and the picker it opens.
//
//   - no Jira for the project: `+` is still the one-click file dialog, exactly
//     as tests/composer.test.tsx pins it (that file stays the authority on the
//     file path — here only that the Jira prop being absent changes nothing);
//   - Jira set up: `+` is a menu, "File…" opens the file dialog from inside its
//     own click handler, "Jira task…" opens the picker;
//   - the picker marks the tasks the session already has, and hands the keys it
//     is given to the page.
//
// What a task looks like once it is attached — saving, failed, saved, the
// stored copy it opens — is the session panel's (tests/used-panel.test.tsx),
// and the whole flow through the page is tests/jira-session-attach.test.tsx.
//
// Under a private `cimode` i18n instance so labels are their keys (see
// tests/composer.test.tsx). Only the two generated clients the picker reads are
// mocked, through ./mock-module.

import { afterEach, beforeEach, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import i18next from 'i18next'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nextProvider } from 'react-i18next'
import { issue } from './jira-fixtures'
import { mockModule } from './mock-module'

let listCalls: unknown[] = []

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

const { Composer } = await import('../src/features/sessions/components/composer')

const cimode = i18next.createInstance()
await cimode.init({ lng: 'cimode', fallbackLng: 'cimode' })

type ComposerProps = Parameters<typeof Composer>[0]
type Attachments = ComposerProps['attachments']

let calls: {
  onSubmit: number
  jiraAttach: string[][]
}

const attachments = (o: Partial<Attachments> = {}): Attachments => ({
  usage: undefined,
  onAttach: () => {},
  attachedJiraKeys: new Set(),
  ...o,
})
const withJira = (o: Partial<Attachments> = {}) =>
  attachments({ jira: { projectId: 'p1', onAttach: (keys) => calls.jiraAttach.push(keys) }, ...o })

const props = (o: Partial<ComposerProps> = {}): ComposerProps => ({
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
  calls = { onSubmit: 0, jiraAttach: [] }
  listCalls = []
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

test('the picker marks a task the session already has, and not one it does not', async () => {
  await mount(props({ attachments: withJira({ attachedJiraKeys: new Set(['AB-1']) }) }))
  await act(async () => {
    byLabel(ATTACH_MENU)?.click()
  })
  await act(async () => {
    menuItem('menuJira')?.click()
  })
  await settle()

  const options = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')]
  const byKey = (key: string) => options.find((o) => o.dataset.key === key)
  expect(byKey('AB-1')?.textContent).toContain('jira.picker.inSession')
  expect(byKey('AB-1')?.getAttribute('aria-disabled')).toBe('true')
  expect(byKey('AB-2')?.textContent).not.toContain('jira.picker.inSession')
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

// --- send ----------------------------------------------------------------------

const sendButton = () => byLabel('sessions.send')

test('a task in the session does not make send appear: a message is its text', async () => {
  await mount(props({ attachments: withJira({ attachedJiraKeys: new Set(['AB-1']) }) }))
  expect(sendButton()).toBeNull()
})
