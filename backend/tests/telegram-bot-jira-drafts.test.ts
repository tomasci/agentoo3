// The agent's Jira drafts in Telegram: each one a message under the answer of
// the turn that made it (features/telegram/jira-cards.ts), with Send, Discard,
// Edit (the draft's page, as a Mini App) and, for several, Send all; redrawn in
// place whenever the draft changes anywhere (the jira_actions event); and the
// buttons themselves (inbound.ts), which act as the person.
//
// Driven through createOutbound.handleEvent and through createBot end to end,
// with a fake Bot API, in-memory services and a virtual clock.

import { describe, expect, test } from 'bun:test'
import './setup-env'
import type { JiraActionDto } from '../src/features/jira/actions-schema'
import { decodeCallback, encodeCallback, MAX_CALLBACK_BYTES } from '../src/features/telegram/callbacks'
import { renderJiraCard, shownOf } from '../src/features/telegram/jira-cards'
import { createOutbound } from '../src/features/telegram/outbound'
import { createBot } from '../src/features/telegram/poller'
import { badRequest } from '../src/lib/errors'
import type { SessionEvent } from '../src/lib/events'
import {
  ALICE,
  BASE_URL,
  BORIS,
  buttonsOf,
  callback,
  createContext,
  createFakeClock,
  createFakeTelegram,
  createWorld,
  ended,
  htmlProblem,
  MALLORY,
  PROJECT_ID,
  projectDto,
  recordingLog,
  SESSION_ID,
  SESSION2_ID,
  seededRandom,
  sessionDto,
  T0,
  type TgCall,
  topicRow,
  turnEvent,
  update,
  userRow,
} from './telegram-bot-harness'

const TURN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const LATER_TURN = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const CREATE = '10000000-0000-4000-8000-000000000001'
const COMMENT = '10000000-0000-4000-8000-000000000002'
const COMMENT2 = '10000000-0000-4000-8000-000000000003'
const MOVE = '10000000-0000-4000-8000-000000000004'
const OPENED = '10000000-0000-4000-8000-000000000005'
const THREAD = 42
const DRAFT_URL = (id: string) => `${BASE_URL}/projects/${PROJECT_ID}/sessions/${SESSION_ID}/jira/drafts/${id}`

const iso = new Date(T0).toISOString()

function action(o: Partial<JiraActionDto> & Pick<JiraActionDto, 'id' | 'kind'>): JiraActionDto {
  return {
    sessionId: SESSION_ID,
    turnId: TURN,
    state: 'draft',
    request: {},
    result: null,
    context: null,
    error: null,
    sentBy: null,
    createdAt: iso,
    updatedAt: iso,
    doneAt: null,
    ...o,
  }
}

const createDraft = (o: Partial<JiraActionDto> = {}) =>
  action({
    id: CREATE,
    kind: 'create',
    request: {
      kind: 'create',
      project: 'AB',
      issueType: 'Bug',
      summary: 'Saving a profile crashes',
      description: '## Steps\n\n1. Open the profile\n2. Save',
      assignee: 'acct-2',
      priority: 'High',
      labels: ['backend'],
      components: ['Backend'],
    },
    context: { target: null, assigneeName: 'Maksym Shmalii' },
    ...o,
  })

const commentDraft = (id = COMMENT, key = 'AB-1', o: Partial<JiraActionDto> = {}) =>
  action({
    id,
    kind: 'comment',
    request: { kind: 'comment', key, body: `QA is **reproducing** ${key} now.` },
    context: {
      target: { key, summary: 'Login fails', status: 'In Progress', statusCategory: 'indeterminate' },
    },
    ...o,
  })

const OPTIONS = { locale: 'en' as const, publicBaseUrl: BASE_URL, projectId: PROJECT_ID, sendAll: 0 }

// --- the card, as drawn ----------------------------------------------------------------------------

describe('renderJiraCard', () => {
  test('a new task’s draft: what it is, its facts, its text folded, and the three buttons', () => {
    const view = renderJiraCard(createDraft(), OPTIONS)
    expect(view.html).toBe(
      [
        '<b>🎫 Draft · New Bug in AB</b>',
        '<b>Saving a profile crashes</b>',
        '<i>Assignee: Maksym Shmalii · Priority: High · Labels: backend · Components: Backend</i>',
        '<blockquote expandable><b>Steps</b>\n\n1. Open the profile\n2. Save</blockquote>',
      ].join('\n'),
    )
    expect(htmlProblem(view.html)).toBeNull()
    expect(view.keyboard?.inline_keyboard).toEqual([
      [
        { text: '✅ Create in Jira', callback_data: `js:${CREATE}` },
        { text: '🗑 Discard', callback_data: `jx:${CREATE}` },
      ],
      [{ text: '✏️ Edit', web_app: { url: DRAFT_URL(CREATE) } }],
    ])
  })

  test('a comment names its task; an edit says which fields and how the description changes', () => {
    const comment = renderJiraCard(commentDraft(), OPTIONS)
    expect(comment.html).toBe(
      [
        '<b>💬 Draft · Comment on AB-1</b>',
        '<b>AB-1</b> · Login fails',
        '<blockquote expandable>QA is <b>reproducing</b> AB-1 now.</blockquote>',
      ].join('\n'),
    )
    expect(buttonsOf({ reply_markup: comment.keyboard })[0]?.text).toBe('✅ Post comment')

    const edit = renderJiraCard(
      action({
        id: CREATE,
        kind: 'edit',
        request: { kind: 'edit', key: 'AB-1', priority: 'High', description: 'Root cause.', descriptionMode: 'replace' },
        context: { target: { key: 'AB-1', summary: 'Login fails', status: null, statusCategory: 'new' } },
      }),
      OPTIONS,
    )
    expect(edit.html).toContain('<b>✏️ Draft · Change to AB-1</b>')
    expect(edit.html).toContain('<i>Fields: priority</i>')
    expect(edit.html).toContain('The new description, replacing the old one:\n<blockquote expandable>Root cause.</blockquote>')
    expect(buttonsOf({ reply_markup: edit.keyboard })[0]?.text).toBe('✅ Apply in Jira')
  })

  test('in Russian, a draft with no description says so, unassigned says so', () => {
    const view = renderJiraCard(
      createDraft({
        request: { kind: 'create', project: 'AB', issueType: 'Task', summary: 'S', assignee: null },
        context: { target: null, assigneeName: null },
      }),
      { ...OPTIONS, locale: 'ru' },
    )
    expect(view.html).toBe(
      '<b>🎫 Черновик · Новый Task в AB</b>\n<b>S</b>\n<i>Без исполнителя</i>\n<i>Без описания</i>',
    )
    expect(buttonsOf({ reply_markup: view.keyboard }).map((b) => b.text)).toEqual([
      '✅ Создать в Jira',
      '🗑 Отменить',
      '✏️ Изменить',
    ])
  })

  test('the last failed send is on the card, which keeps its buttons', () => {
    const view = renderJiraCard(commentDraft(COMMENT, 'AB-1', { error: 'Jira did not allow this' }), OPTIONS)
    expect(view.html.endsWith('⚠️ The last try failed: Jira did not allow this')).toBe(true)
    expect(view.keyboard).toBeDefined()
  })

  test('being sent: no buttons; sent: the link to what Jira has; discarded: one line', () => {
    expect(renderJiraCard(commentDraft(COMMENT, 'AB-1', { state: 'sending' }), OPTIONS)).toMatchObject({
      keyboard: undefined,
    })
    const created = renderJiraCard(
      createDraft({
        state: 'done',
        sentBy: 'user',
        result: {
          key: 'AB-101',
          url: 'https://acme.atlassian.net/browse/AB-101',
          summary: 'Saving a profile crashes',
          status: 'To Do',
          statusCategory: 'new',
          fileId: null,
        },
      }),
      OPTIONS,
    )
    expect(created).toEqual({
      html: '<b>✅ Created AB-101</b> · <a href="https://acme.atlassian.net/browse/AB-101">Open in Jira</a>\nSaving a profile crashes',
      keyboard: undefined,
    })
    const commented = renderJiraCard(
      commentDraft(COMMENT, 'AB-1', {
        state: 'done',
        result: {
          key: 'AB-1',
          url: 'https://acme.atlassian.net/browse/AB-1',
          summary: 'Login fails',
          status: 'In Progress',
          statusCategory: 'indeterminate',
          commentUrl: 'https://acme.atlassian.net/browse/AB-1?focusedCommentId=7',
          fileId: null,
        },
      }),
      OPTIONS,
    )
    // What was posted stays readable in the topic.
    expect(commented.html).toBe(
      '<b>✅ Commented on AB-1</b> · <a href="https://acme.atlassian.net/browse/AB-1?focusedCommentId=7">Open the comment</a>\n' +
        '<blockquote expandable>QA is <b>reproducing</b> AB-1 now.</blockquote>',
    )
    expect(renderJiraCard(commentDraft(COMMENT, 'AB-1', { state: 'discarded' }), OPTIONS)).toEqual({
      html: '🗑 Discarded draft: comment on AB-1',
      keyboard: undefined,
    })
  })

  test('a long text is cut to fit one message, on the Markdown, never inside a tag', () => {
    const long = Array.from({ length: 400 }, (_, i) => `- point **${i}** with \`code\` and text`).join('\n')
    const view = renderJiraCard(commentDraft(COMMENT, 'AB-1', { request: { kind: 'comment', key: 'AB-1', body: long } }), OPTIONS)
    expect(view.html.length).toBeLessThanOrEqual(3_900)
    expect(htmlProblem(view.html)).toBeNull()
    expect(view.html.endsWith('<i>… the rest is on the draft’s page</i>')).toBe(true)
  })

  test('no web address, no Edit; the turn’s last draft carries Send all for two or more', () => {
    const bare = renderJiraCard(commentDraft(), { ...OPTIONS, publicBaseUrl: null })
    expect(buttonsOf({ reply_markup: bare.keyboard }).map((b) => b.text)).toEqual(['✅ Post comment', '🗑 Discard'])
    const carrier = renderJiraCard(commentDraft(), { ...OPTIONS, sendAll: 3 })
    expect(buttonsOf({ reply_markup: carrier.keyboard }).at(-1)).toEqual({
      text: '▶ Send all (3)',
      callback_data: `ja:${TURN}`,
    })
  })

  test('what a card shows compares equal while nothing it shows changed', () => {
    const a = shownOf(renderJiraCard(commentDraft(), OPTIONS))
    const b = shownOf(renderJiraCard({ ...commentDraft(), updatedAt: new Date(T0 + 5).toISOString() }, OPTIONS))
    expect(a).toBe(b)
    expect(shownOf(renderJiraCard(commentDraft(COMMENT, 'AB-1', { state: 'discarded' }), OPTIONS))).not.toBe(a)
  })
})

describe('the buttons’ data', () => {
  test('send, discard and send-all round-trip, within Telegram’s 64 bytes', () => {
    for (const cb of [
      { kind: 'jiraSend', actionId: CREATE },
      { kind: 'jiraDiscard', actionId: CREATE },
      { kind: 'jiraSendAll', turnId: TURN },
    ] as const) {
      const data = encodeCallback(cb)
      expect(new TextEncoder().encode(data).length).toBeLessThanOrEqual(MAX_CALLBACK_BYTES)
      expect(decodeCallback(data)).toEqual(cb)
    }
    expect(decodeCallback('js:not-a-uuid')).toBeNull()
    expect(decodeCallback(`js:${CREATE}:extra`)).toBeNull()
    expect(decodeCallback(`ja:${TURN.toUpperCase()}`)).toEqual({ kind: 'jiraSendAll', turnId: TURN })
  })
})

// --- posting and redrawing --------------------------------------------------------------------------

function outboundSetup(p: { twoChats?: boolean } = {}) {
  const clock = createFakeClock()
  const tg = createFakeTelegram(clock)
  const world = createWorld()
  world.users.set(ALICE.id, userRow(ALICE.id, { languageCode: 'en' }))
  world.users.set(BORIS.id, userRow(BORIS.id, { languageCode: 'ru' }))
  world.projects.push(projectDto({ id: PROJECT_ID, name: 'Web' }))
  world.jiraProjects.add(PROJECT_ID)
  world.sessions.set(SESSION_ID, sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, title: 'Fix login' }))
  const a = topicRow({ chatId: ALICE.id, messageThreadId: THREAD })
  world.topics.set(a.id, a)
  const b = topicRow({ chatId: BORIS.id, messageThreadId: 7 })
  if (p.twoChats) world.topics.set(b.id, b)
  const ctx = createContext(world, tg, clock)
  const log = ctx.log
  const outbound = createOutbound(ctx)
  const event = async (e: SessionEvent) => {
    await outbound.handleEvent(e.sessionId, e)
    await outbound.idle()
    await ctx.sender.idle()
  }
  const turnEnds = async (seq: number, promptMessageId: string) => {
    world.turns.set(SESSION_ID, [ended(seq, { finalText: 'The draft is ready under my reply.', promptMessageId })])
    await event(turnEvent(SESSION_ID, seq, 'completed'))
  }
  const changed = () => event({ kind: 'jira_actions', sessionId: SESSION_ID })
  return { clock, tg, world, ctx, outbound, a, b, event, turnEnds, changed, log }
}

const texts = (calls: TgCall[]) => calls.map((c) => String(c.params.text).split('\n')[0])

describe('cards under the answer', () => {
  test('after the answer, one card per draft the turn left, Send all on the last; nothing for the rest', async () => {
    const s = outboundSetup()
    s.world.jiraActions.set(SESSION_ID, [
      createDraft(),
      commentDraft(),
      action({ id: MOVE, kind: 'transition', state: 'done', request: { kind: 'transition', key: 'AB-1', to: 'QA' } }),
      action({ id: OPENED, kind: 'open', state: 'done', request: { kind: 'open', key: 'AB-1' } }),
    ])

    await s.turnEnds(5, TURN)

    const sent = s.tg.of('sendMessage')
    expect(texts(sent)).toEqual([
      'The draft is ready under my reply.',
      '<b>🎫 Draft · New Bug in AB</b>',
      '<b>💬 Draft · Comment on AB-1</b>',
    ])
    for (const card of sent.slice(1)) {
      expect(card.params.message_thread_id).toBe(THREAD)
      expect(card.params.parse_mode).toBe('HTML')
      expect(htmlProblem(String(card.params.text))).toBeNull()
    }
    expect(buttonsOf(sent[1]?.params ?? {}).map((b) => b.text)).toEqual(['✅ Create in Jira', '🗑 Discard', '✏️ Edit'])
    expect(buttonsOf(sent[2]?.params ?? {}).at(-1)).toEqual({ text: '▶ Send all (2)', callback_data: `ja:${TURN}` })
    // Remembered, so they can be redrawn.
    expect(s.world.jiraCards.map((c) => [c.actionId, c.turnId, c.messageId])).toEqual([
      [CREATE, TURN, 1001],
      [COMMENT, TURN, 1002],
    ])
  })

  test('a draft sent from the app before the turn ended gets no card; one waiting from earlier does', async () => {
    const s = outboundSetup()
    s.world.jiraActions.set(SESSION_ID, [
      commentDraft(COMMENT2, 'AB-2', { turnId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }),
      createDraft({ state: 'done' }),
    ])
    await s.turnEnds(5, TURN)
    expect(texts(s.tg.of('sendMessage')).slice(1)).toEqual(['<b>💬 Draft · Comment on AB-2</b>'])
  })

  test('each chat gets its own cards, in its own language', async () => {
    const s = outboundSetup({ twoChats: true })
    s.world.jiraActions.set(SESSION_ID, [commentDraft()])
    await s.turnEnds(5, TURN)
    const cards = s.tg.of('sendMessage').filter((c) => String(c.params.text).includes('AB-1'))
    expect(cards.map((c) => [c.params.chat_id, String(c.params.text).split('\n')[0]])).toEqual(
      expect.arrayContaining([
        [ALICE.id, '<b>💬 Draft · Comment on AB-1</b>'],
        [BORIS.id, '<b>💬 Черновик · Комментарий к AB-1</b>'],
      ]),
    )
  })

  test('a turn with no drafts adds nothing; Jira that cannot be read costs only the cards', async () => {
    const s = outboundSetup()
    await s.turnEnds(5, TURN)
    expect(s.tg.of('sendMessage')).toHaveLength(1)

    const t = outboundSetup()
    t.world.jiraActions.set(SESSION_ID, [commentDraft()])
    t.world.failNext('jiraActions.listActions', new Error('database is down'))
    await t.turnEnds(5, TURN)
    expect(texts(t.tg.of('sendMessage'))).toEqual(['The draft is ready under my reply.'])
    expect(t.log.lines.some((l) => l.message.includes('Could not post the Jira drafts'))).toBe(true)
  })

  test('a draft the agent revised in a later turn is posted again there, the old card told so', async () => {
    const s = outboundSetup()
    s.world.jiraActions.set(SESSION_ID, [commentDraft()])
    await s.turnEnds(5, TURN)
    s.tg.clear()

    const revised = commentDraft(COMMENT, 'AB-1', {
      turnId: LATER_TURN,
      request: { kind: 'comment', key: 'AB-1', body: 'QA has reproduced it.' },
    })
    s.world.jiraActions.set(SESSION_ID, [revised])
    await s.turnEnds(6, LATER_TURN)

    expect(texts(s.tg.of('sendMessage'))).toEqual([
      'The draft is ready under my reply.',
      '<b>💬 Draft · Comment on AB-1</b>',
    ])
    const told = s.tg.of('editMessageText').find((c) => c.params.message_id === 1001)
    expect(told?.params.text).toBe('<i>↪ This draft was changed; the newer version is further down.</i>')
    expect(told?.params.reply_markup).toEqual({ inline_keyboard: [] })
    expect(s.world.jiraCards.map((c) => [c.actionId, c.turnId, c.messageId])).toEqual([[COMMENT, LATER_TURN, 1003]])
  })
})

describe('cards follow their drafts', () => {
  test('sent anywhere: the card turns into what Jira has, buttons gone; an unchanged card is not touched', async () => {
    const s = outboundSetup()
    s.world.jiraActions.set(SESSION_ID, [createDraft(), commentDraft()])
    await s.turnEnds(5, TURN)
    s.tg.clear()

    await s.world.services.jiraActions.sendDraft(SESSION_ID, CREATE, 'user')
    await s.changed()

    const edits = s.tg.of('editMessageText')
    // The created task's card, and the comment's, which loses "Send all" with
    // only one draft left; nothing else.
    expect(edits.map((c) => c.params.message_id)).toEqual([1001, 1002])
    expect(edits[0]?.params.text).toBe(
      '<b>✅ Created AB-101</b> · <a href="https://acme.atlassian.net/browse/AB-101">Open in Jira</a>\nSaving a profile crashes',
    )
    expect(edits[0]?.params.reply_markup).toEqual({ inline_keyboard: [] })
    expect(buttonsOf(edits[1]?.params ?? {}).map((b) => b.text)).toEqual(['✅ Post comment', '🗑 Discard', '✏️ Edit'])

    s.tg.clear()
    await s.changed()
    expect(s.tg.of('editMessageText')).toEqual([])
  })

  test('edited on its page: the card shows the new text and keeps its buttons', async () => {
    const s = outboundSetup()
    s.world.jiraActions.set(SESSION_ID, [commentDraft()])
    await s.turnEnds(5, TURN)
    s.tg.clear()
    const [draft] = s.world.jiraActions.get(SESSION_ID) ?? []
    if (draft) draft.request = { kind: 'comment', key: 'AB-1', body: 'Edited by hand.' }
    await s.changed()
    const [edit] = s.tg.of('editMessageText')
    expect(String(edit?.params.text)).toContain('<blockquote expandable>Edited by hand.</blockquote>')
    expect(buttonsOf(edit?.params ?? {})[0]?.callback_data).toBe(`js:${COMMENT}`)
  })

  test('a card whose message was deleted is forgotten; "not modified" is taken as shown', async () => {
    const s = outboundSetup()
    s.world.jiraActions.set(SESSION_ID, [commentDraft(), commentDraft(COMMENT2, 'AB-2')])
    await s.turnEnds(5, TURN)
    s.tg.fail('editMessageText', { code: 400, description: 'Bad Request: message to edit not found' }, 1, (p) => p.message_id === 1001)
    s.tg.fail('editMessageText', { code: 400, description: 'Bad Request: message is not modified' }, 1, (p) => p.message_id === 1002)
    for (const draft of s.world.jiraActions.get(SESSION_ID) ?? []) draft.state = 'discarded'
    await s.changed()
    expect(s.world.jiraCards.map((c) => c.messageId)).toEqual([1002])
    s.tg.clear()
    await s.changed()
    expect(s.tg.of('editMessageText')).toEqual([])
  })
})

// --- the buttons, through the running bot ------------------------------------------------------------

async function running() {
  const clock = createFakeClock()
  const tg = createFakeTelegram(clock)
  const world = createWorld()
  world.users.set(ALICE.id, userRow(ALICE.id, { languageCode: 'en' }))
  world.projects.push(projectDto({ id: PROJECT_ID, name: 'Web' }))
  world.jiraProjects.add(PROJECT_ID)
  world.sessions.set(SESSION_ID, sessionDto({ id: SESSION_ID, projectId: PROJECT_ID, title: 'Fix login' }))
  world.sessions.set(SESSION2_ID, sessionDto({ id: SESSION2_ID, projectId: PROJECT_ID, title: 'Other' }))
  const topic = topicRow({ chatId: ALICE.id, messageThreadId: THREAD })
  world.topics.set(topic.id, topic)
  world.jiraActions.set(SESSION_ID, [createDraft(), commentDraft(), commentDraft(COMMENT2, 'AB-2')])
  const log = recordingLog()
  const bot = createBot({ services: world.services, createClient: (token) => tg.client(token), clock, log, random: seededRandom() })
  await bot.tick()
  tg.clear()
  world.calls.length = 0
  let nextId = 1
  const press = async (from: typeof ALICE, data: string, thread = THREAD) => {
    tg.queueUpdates(update(nextId++, callback(from, data, { thread })))
    await bot.pollOnce()
    await bot.idle()
  }
  const toast = () => tg.of('answerCallbackQuery').at(-1)?.params.text
  return { tg, world, bot, topic, press, toast }
}

describe('the buttons', () => {
  test('Create in Jira sends the draft as the person and says what was created', async () => {
    const s = await running()
    await s.press(ALICE, `js:${CREATE}`)
    expect(s.world.calls.find((c) => c.fn === 'jiraActions.sendDraft')?.args).toEqual([SESSION_ID, CREATE, 'user'])
    expect(s.toast()).toBe('Created AB-101')
  })

  test('Post comment, then pressing it again: already sent', async () => {
    const s = await running()
    await s.press(ALICE, `js:${COMMENT}`)
    expect(s.toast()).toBe('Sent to Jira')
    await s.press(ALICE, `js:${COMMENT}`)
    expect(s.toast()).toBe('This draft is not waiting any more')
  })

  test('a send Jira refuses says why, and the draft stays a draft', async () => {
    const s = await running()
    s.world.jiraRefusals.set(COMMENT, badRequest('Jira refused the change: body: too long'))
    await s.press(ALICE, `js:${COMMENT}`)
    expect(s.toast()).toBe('Jira refused the change: body: too long')
    expect(s.world.jiraActions.get(SESSION_ID)?.find((a) => a.id === COMMENT)?.state).toBe('draft')
  })

  test('Discard discards as the person', async () => {
    const s = await running()
    await s.press(ALICE, `jx:${COMMENT}`)
    expect(s.world.calls.find((c) => c.fn === 'jiraActions.discardDraft')?.args).toEqual([SESSION_ID, COMMENT, 'user'])
    expect(s.toast()).toBe('Discarded')
  })

  test('Send all sends the drafts that turn’s cards show in this topic, and answers at once', async () => {
    const s = await running()
    s.world.jiraCards.push(
      { id: 'card-a', topicId: s.topic.id, actionId: COMMENT, turnId: TURN, messageId: 1, shown: '', createdAt: new Date(T0) },
      { id: 'card-b', topicId: s.topic.id, actionId: COMMENT2, turnId: TURN, messageId: 2, shown: '', createdAt: new Date(T0) },
      { id: 'card-c', topicId: s.topic.id, actionId: CREATE, turnId: LATER_TURN, messageId: 3, shown: '', createdAt: new Date(T0) },
    )
    await s.press(ALICE, `ja:${TURN}`)
    expect(s.world.calls.filter((c) => c.fn === 'jiraActions.sendDraft').map((c) => c.args[1])).toEqual([COMMENT, COMMENT2])
    expect(s.toast()).toBe('⏳ Sending to Jira…')
  })

  test('a draft of another session, or a button pressed outside its topic, does nothing', async () => {
    const s = await running()
    s.world.jiraActions.set(SESSION2_ID, [commentDraft(COMMENT2, 'AB-2', { sessionId: SESSION2_ID })])
    s.world.jiraActions.set(SESSION_ID, [createDraft()])
    // COMMENT2 is SESSION2's; this topic is SESSION's.
    await s.press(ALICE, `js:${COMMENT2}`)
    expect(s.toast()).toBe('That did not work. Try again.')
    // In a thread this chat has no topic for.
    await s.press(ALICE, `js:${CREATE}`, 999)
    expect(s.toast()).toBe('That did not work. Try again.')
    // From someone not allowed to use the bot: not even answered as ours.
    await s.press(MALLORY, `js:${CREATE}`)
    expect(s.world.calls.some((c) => c.fn === 'jiraActions.sendDraft')).toBe(false)
  })
})
