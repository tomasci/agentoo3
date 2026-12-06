// The main chat, outside any topic: help, and the two ways a session gets a
// topic, /new (a session that does not exist yet) and /sessions (one that does).
//
// Both are menus: a message with buttons that is edited in place as the user
// picks a project, then an agent or a session. What the menu offered lives in
// memory (a "flow"), and the buttons carry only an index into it plus the
// flow's token, so a button can never name a project or session the menu did
// not show, and nothing but ids and short tokens travels in `callback_data`.
// A flow outlives neither the process nor 30 minutes; a press on a stale one
// is answered with "expired, send the command again".

import type { TurnMode } from '@/features/sessions/schema'
import { BindingConflictError } from './bindings'
import { type Callback, encodeCallback, newFlowToken } from './callbacks'
import type { InlineKeyboardButton, InlineKeyboardMarkup } from './client'
import type { BotContext } from './context'
import { deliverMarkdown } from './deliver'
import { escapeAttribute, escapeHtml, topicName, truncateText } from './format'
import { type Locale, t, tHtml } from './i18n'
import { openAppKeyboard, topicKeyboard, topicLink } from './keyboards'
import { editHtml, reasonOf, replyHtml } from './messaging'
import { describeError } from './runtime'
import type { OrchestratorChoice } from './services'

export const PAGE_SIZE = 8
export const SESSION_LIST_LIMIT = 10
const FLOW_TTL_MS = 30 * 60_000
const MAX_FLOWS = 200
const BUTTON_LABEL_MAX = 56
/** The agent every library ships, and so the one offered first. */
const DEFAULT_ORCHESTRATOR = 'orchestrator'

interface ProjectChoice {
  id: string
  name: string
}

interface SessionChoice {
  id: string
  title: string | null
  status: string
}

type FlowKind = 'new' | 'sessions'

interface Flow {
  id: string
  kind: FlowKind
  chatId: number
  /** The title given to /new, for the session about to be made. */
  title: string | null
  projects: ProjectChoice[]
  project: ProjectChoice | null
  agents: string[]
  sessions: SessionChoice[]
  expiresAt: number
}

/** What the lobby needs of the outbound half. */
export interface LobbyHooks {
  noteBound(sessionId: string): void
  resume(sessionId: string): Promise<void>
}

// --- pure pieces -----------------------------------------------------------------

/** The agents to offer, the default first and the rest in the order given. */
export function orderAgents(agents: OrchestratorChoice[]): string[] {
  const names = agents.map((agent) => agent.name)
  return [
    ...names.filter((name) => name === DEFAULT_ORCHESTRATOR),
    ...names.filter((name) => name !== DEFAULT_ORCHESTRATOR),
  ]
}

/** `items` page `page` (0-based, clamped), and how many pages there are. */
export function paginate<T>(items: readonly T[], page: number, size = PAGE_SIZE) {
  const pages = Math.max(1, Math.ceil(items.length / size))
  const current = Math.min(Math.max(0, page), pages - 1)
  return {
    items: items.slice(current * size, (current + 1) * size),
    page: current,
    pages,
    offset: current * size,
  }
}

const button = (text: string, callback: Callback): InlineKeyboardButton => ({
  text: truncateText(text, BUTTON_LABEL_MAX),
  callback_data: encodeCallback(callback),
})

/** The project menu of either flow: one project per row, a pager when there
 * are more than a page, and Cancel. */
export function projectKeyboard(
  flow: Pick<Flow, 'id' | 'kind' | 'projects'>,
  page: number,
  locale: Locale,
): InlineKeyboardMarkup {
  const view = paginate(flow.projects, page)
  const pick = flow.kind === 'new' ? 'newProject' : 'sessionsProject'
  const turn = flow.kind === 'new' ? 'newPage' : 'sessionsPage'
  const rows: InlineKeyboardButton[][] = view.items.map((project, i) => [
    button(project.name, { kind: pick, flow: flow.id, index: view.offset + i }),
  ])
  if (view.pages > 1) {
    const pager: InlineKeyboardButton[] = []
    if (view.page > 0) {
      pager.push(button(t(locale, 'btn.prev'), { kind: turn, flow: flow.id, page: view.page - 1 }))
    }
    if (view.page < view.pages - 1) {
      pager.push(button(t(locale, 'btn.next'), { kind: turn, flow: flow.id, page: view.page + 1 }))
    }
    rows.push(pager)
  }
  rows.push([button(t(locale, 'btn.cancel'), { kind: 'cancel', flow: flow.id })])
  return { inline_keyboard: rows }
}

const shortId = (sessionId: string): string => sessionId.slice(0, 8)

// --- the flow store --------------------------------------------------------------

export function createFlowStore(now: () => number, random: () => number) {
  const flows = new Map<string, Flow>()

  const prune = () => {
    const t0 = now()
    for (const [id, flow] of flows) if (flow.expiresAt <= t0) flows.delete(id)
  }

  return {
    create(init: Omit<Flow, 'id' | 'expiresAt'>): Flow {
      prune()
      // Bounded: a user who opens menus without finishing them cannot grow the
      // process. The oldest goes first (a Map iterates in insertion order).
      while (flows.size >= MAX_FLOWS) {
        const oldest = flows.keys().next().value
        if (oldest === undefined) break
        flows.delete(oldest)
      }
      let id = newFlowToken(random)
      while (flows.has(id)) id = newFlowToken(random)
      const flow: Flow = { ...init, id, expiresAt: now() + FLOW_TTL_MS }
      flows.set(id, flow)
      return flow
    },
    /** The flow, if it is still open and belongs to this chat. Touching a flow
     * keeps it open: a user paging through a long list is not idle. */
    get(id: string, chatId: number): Flow | undefined {
      prune()
      const flow = flows.get(id)
      if (!flow || flow.chatId !== chatId) return undefined
      flow.expiresAt = now() + FLOW_TTL_MS
      return flow
    },
    delete(id: string) {
      flows.delete(id)
    },
    get size() {
      return flows.size
    },
  }
}

// --- the lobby -------------------------------------------------------------------

export interface Lobby {
  /** The help text; in a topic when `threadId` is given. */
  help(chatId: number, locale: Locale, threadId?: number): Promise<void>
  hint(chatId: number, locale: Locale): Promise<void>
  startNew(chatId: number, titleArg: string, locale: Locale): Promise<void>
  startSessions(chatId: number, locale: Locale): Promise<void>
  /** Handles a menu button. `ack` answers the callback query (once). */
  onCallback(
    callback: Callback,
    at: { chatId: number; messageId: number },
    locale: Locale,
    ack: (text?: string) => Promise<void>,
  ): Promise<void>
}

export function createLobby(ctx: BotContext, hooks: LobbyHooks): Lobby {
  const { services, log } = ctx
  const flows = createFlowStore(() => ctx.clock.now(), ctx.random)

  const linkTo = (threadId: number, label: string): string | null =>
    ctx.botUsername
      ? `<a href="${escapeAttribute(topicLink(ctx.botUsername, threadId))}">${escapeHtml(label)}</a>`
      : null

  async function defaultMode(chatId: number): Promise<TurnMode> {
    return (await services.bindings.getUser(chatId))?.defaultMode ?? 'code'
  }

  /** Makes a topic for `sessionId`, binds it, and says hello in it. The part of
   * both flows that is the same once the session exists. Returns the topic's
   * thread id. */
  async function openTopic(args: {
    chatId: number
    locale: Locale
    project: ProjectChoice
    sessionId: string
    sessionTitle: string | null
    /** What stands in for a title until the session has one. */
    untitled: string
    existingSession: boolean
  }): Promise<number> {
    const { chatId, locale, project, sessionId } = args
    const mode = await defaultMode(chatId)
    const topic = await ctx.client.createForumTopic({
      chat_id: chatId,
      name: topicName(project.name, args.sessionTitle, args.untitled),
    })
    const binding = await services.bindings.bindTopic(
      chatId,
      topic.message_thread_id,
      sessionId,
      mode,
    )
    hooks.noteBound(sessionId)

    const label = args.sessionTitle ?? args.untitled
    const keyboard = topicKeyboard({
      topicId: binding.id,
      mode: binding.mode,
      locale,
      publicBaseUrl: ctx.publicBaseUrl,
      projectId: project.id,
      sessionId,
    })
    const to = { chatId, threadId: topic.message_thread_id }
    const params = { project: project.name, session: label }
    if (!args.existingSession) {
      await replyHtml(ctx, to, tHtml(locale, 'topic.welcome', params), keyboard)
      return topic.message_thread_id
    }

    // An existing session: the turn that is running right now was started before
    // this binding, so the cursor (which starts at the newest message) would
    // skip its answer. Pull it back, then show what the session last said.
    await services.bindings.rewindToOpenTurns(binding.id)
    const last = await services.bindings.lastFinalAnswer(sessionId)
    const header = last
      ? `${t(locale, 'topic.linked', params)}\n\n${t(locale, 'topic.lastAnswer')}`
      : t(locale, 'topic.linked', params)
    await deliverMarkdown({ client: ctx.client, sender: ctx.sender }, to, locale, {
      markdown: last?.finalText ?? '',
      header,
      keyboard,
    })
    await hooks.resume(sessionId)
    return topic.message_thread_id
  }

  // --- /new ----------------------------------------------------------------------

  async function startNew(chatId: number, titleArg: string, locale: Locale) {
    const ready = (await services.projects.listProjects()).filter(
      (project) => project.status === 'ready',
    )
    if (ready.length === 0) {
      await replyHtml(ctx, { chatId }, tHtml(locale, 'new.noProjects'))
      return
    }
    // The title is what the session will be called, so it has to be one the
    // API would accept: one line, at most 200 characters.
    const title = truncateText(titleArg.replace(/\s+/g, ' ').trim(), 200) || null
    const flow = flows.create({
      kind: 'new',
      chatId,
      title,
      projects: ready.map(({ id, name }) => ({ id, name })),
      project: null,
      agents: [],
      sessions: [],
    })
    const text = title
      ? tHtml(locale, 'new.pickProjectTitled', { title })
      : tHtml(locale, 'new.pickProject')
    await replyHtml(ctx, { chatId }, text, projectKeyboard(flow, 0, locale))
  }

  async function afterProjectChosen(
    flow: Flow,
    project: ProjectChoice,
    at: { chatId: number; messageId: number },
    locale: Locale,
    ack: (text?: string) => Promise<void>,
  ) {
    const choices = orderAgents(await services.agents.listOrchestrators())
    if (choices.length === 0) {
      await ack()
      await editHtml(ctx, at.chatId, at.messageId, tHtml(locale, 'new.noAgents'))
      flows.delete(flow.id)
      return
    }
    flow.project = project
    flow.agents = choices
    if (choices.length === 1) {
      await createFromFlow(flow, choices[0] as string, at, locale, ack)
      return
    }
    await ack()
    const rows = choices.map((name, index) => [
      button(name, { kind: 'newAgent', flow: flow.id, index }),
    ])
    rows.push([button(t(locale, 'btn.cancel'), { kind: 'cancel', flow: flow.id })])
    await editHtml(
      ctx,
      at.chatId,
      at.messageId,
      tHtml(locale, 'new.pickAgent', { project: project.name }),
      { inline_keyboard: rows },
    )
  }

  async function createFromFlow(
    flow: Flow,
    agent: string,
    at: { chatId: number; messageId: number },
    locale: Locale,
    ack: (text?: string) => Promise<void>,
  ) {
    const project = flow.project
    if (!project) return
    // Answered now: creating a session can take a while (a git worktree, a
    // fetch), and a callback query that is not answered in time expires.
    await ack()
    flows.delete(flow.id)
    await editHtml(ctx, at.chatId, at.messageId, tHtml(locale, 'new.creating'))

    let session: Awaited<ReturnType<typeof services.sessions.createSession>>
    try {
      session = await services.sessions.createSession(project.id, {
        ...(flow.title && { title: flow.title }),
        orchestrator: agent,
      })
    } catch (error) {
      log.warn(`/new could not create a session: ${describeError(error)}`)
      await editHtml(
        ctx,
        at.chatId,
        at.messageId,
        tHtml(locale, 'new.createFailed', { reason: reasonOf(locale, error) }),
      )
      return
    }

    let threadId: number
    try {
      threadId = await openTopic({
        chatId: at.chatId,
        locale,
        project,
        sessionId: session.id,
        sessionTitle: session.title,
        untitled: t(locale, 'session.untitled'),
        existingSession: false,
      })
    } catch (error) {
      log.warn(`/new made session ${session.id} but no topic: ${describeError(error)}`)
      await editHtml(
        ctx,
        at.chatId,
        at.messageId,
        tHtml(locale, 'new.topicFailed', { reason: reasonOf(locale, error) }),
      )
      return
    }

    const link = linkTo(threadId, t(locale, 'new.openTopic'))
    const params = {
      session: session.title ?? t(locale, 'session.untitled'),
      project: project.name,
    }
    await editHtml(
      ctx,
      at.chatId,
      at.messageId,
      link
        ? tHtml(locale, 'new.created', params, { link })
        : tHtml(locale, 'new.createdNoLink', params),
    )
  }

  // --- /sessions -----------------------------------------------------------------

  async function startSessions(chatId: number, locale: Locale) {
    const all = await services.projects.listProjects()
    if (all.length === 0) {
      await replyHtml(ctx, { chatId }, tHtml(locale, 'sessions.noProjects'))
      return
    }
    const flow = flows.create({
      kind: 'sessions',
      chatId,
      title: null,
      projects: all.map(({ id, name }) => ({ id, name })),
      project: null,
      agents: [],
      sessions: [],
    })
    await replyHtml(
      ctx,
      { chatId },
      tHtml(locale, 'sessions.pickProject'),
      projectKeyboard(flow, 0, locale),
    )
  }

  async function showSessions(
    flow: Flow,
    project: ProjectChoice,
    at: { chatId: number; messageId: number },
    locale: Locale,
    ack: (text?: string) => Promise<void>,
  ) {
    await ack()
    const recent = (await services.sessions.listSessions(project.id)).slice(0, SESSION_LIST_LIMIT)
    if (recent.length === 0) {
      await editHtml(
        ctx,
        at.chatId,
        at.messageId,
        tHtml(locale, 'sessions.none', { project: project.name }),
      )
      flows.delete(flow.id)
      return
    }
    flow.project = project
    flow.sessions = recent.map(({ id, title, status }) => ({ id, title, status }))
    const statusLabel = (status: string) =>
      status in STATUS_KEYS ? t(locale, STATUS_KEYS[status as keyof typeof STATUS_KEYS]) : status
    const rows = flow.sessions.map((session, index) => [
      button(
        `${t(locale, 'btn.openHere')} · ${session.title?.trim() || shortId(session.id)} (${statusLabel(session.status)})`,
        { kind: 'sessionsOpen', flow: flow.id, index },
      ),
    ])
    rows.push([button(t(locale, 'btn.cancel'), { kind: 'cancel', flow: flow.id })])
    await editHtml(
      ctx,
      at.chatId,
      at.messageId,
      tHtml(locale, 'sessions.pick', { project: project.name }),
      { inline_keyboard: rows },
    )
  }

  async function openSession(
    flow: Flow,
    choice: SessionChoice,
    at: { chatId: number; messageId: number },
    locale: Locale,
    ack: (text?: string) => Promise<void>,
  ) {
    const project = flow.project
    if (!project) return
    await ack()
    flows.delete(flow.id)

    const existing = await services.bindings.findBySession(at.chatId, choice.id)
    if (existing) {
      const link = linkTo(existing.messageThreadId, t(locale, 'new.openTopic'))
      await editHtml(
        ctx,
        at.chatId,
        at.messageId,
        link
          ? tHtml(locale, 'sessions.alreadyHere', {}, { link })
          : tHtml(locale, 'sessions.alreadyHereNoLink'),
      )
      return
    }

    try {
      const threadId = await openTopic({
        chatId: at.chatId,
        locale,
        project,
        sessionId: choice.id,
        sessionTitle: choice.title?.trim() || null,
        untitled: shortId(choice.id),
        existingSession: true,
      })
      const link = linkTo(threadId, t(locale, 'new.openTopic'))
      await editHtml(
        ctx,
        at.chatId,
        at.messageId,
        link
          ? tHtml(locale, 'sessions.opened', {}, { link })
          : tHtml(locale, 'sessions.openedNoLink'),
      )
    } catch (error) {
      // Two presses (or two devices) racing for one session: the loser's topic
      // is the stray, and the message says why nothing new appeared.
      const reason =
        error instanceof BindingConflictError
          ? t(locale, 'sessions.alreadyHereNoLink')
          : reasonOf(locale, error)
      log.warn(`/sessions could not open ${choice.id}: ${describeError(error)}`)
      await editHtml(ctx, at.chatId, at.messageId, tHtml(locale, 'sessions.openFailed', { reason }))
    }
  }

  // --- buttons -------------------------------------------------------------------

  async function onCallback(
    callback: Callback,
    at: { chatId: number; messageId: number },
    locale: Locale,
    ack: (text?: string) => Promise<void>,
  ) {
    if (callback.kind === 'mode' || callback.kind === 'stop') return // not ours; inbound handles them
    const flow = flows.get(callback.flow, at.chatId)
    if (!flow) {
      await ack(t(locale, 'toast.expired'))
      await editHtml(ctx, at.chatId, at.messageId, tHtml(locale, 'toast.expired')).catch(() => {})
      return
    }

    switch (callback.kind) {
      case 'cancel':
        await ack()
        flows.delete(flow.id)
        await editHtml(ctx, at.chatId, at.messageId, tHtml(locale, 'menu.cancelled'))
        return
      case 'newPage':
      case 'sessionsPage': {
        await ack()
        await editHtml(
          ctx,
          at.chatId,
          at.messageId,
          flow.kind === 'new' && flow.title
            ? tHtml(locale, 'new.pickProjectTitled', { title: flow.title })
            : tHtml(locale, flow.kind === 'new' ? 'new.pickProject' : 'sessions.pickProject'),
          projectKeyboard(flow, callback.page, locale),
        )
        return
      }
      case 'newProject':
      case 'sessionsProject': {
        const project = flow.projects[callback.index]
        if (!project || flow.kind !== (callback.kind === 'newProject' ? 'new' : 'sessions')) {
          await ack(t(locale, 'toast.failed'))
          return
        }
        if (flow.kind === 'new') await afterProjectChosen(flow, project, at, locale, ack)
        else await showSessions(flow, project, at, locale, ack)
        return
      }
      case 'newAgent': {
        const agent = flow.agents[callback.index]
        if (!agent || flow.kind !== 'new') {
          await ack(t(locale, 'toast.failed'))
          return
        }
        await createFromFlow(flow, agent, at, locale, ack)
        return
      }
      case 'sessionsOpen': {
        const choice = flow.sessions[callback.index]
        if (!choice || flow.kind !== 'sessions') {
          await ack(t(locale, 'toast.failed'))
          return
        }
        await openSession(flow, choice, at, locale, ack)
        return
      }
    }
  }

  return {
    help: (chatId, locale, threadId) =>
      replyHtml(
        ctx,
        { chatId, ...(threadId !== undefined && { threadId }) },
        tHtml(locale, 'help.text'),
        openAppKeyboard(ctx.publicBaseUrl, locale),
      ).then(() => {}),
    hint: (chatId, locale) =>
      replyHtml(ctx, { chatId }, tHtml(locale, 'lobby.hint')).then(() => {}),
    startNew,
    startSessions,
    onCallback,
  }
}

const STATUS_KEYS = {
  idle: 'status.idle',
  queued: 'status.queued',
  running: 'status.running',
  interrupted: 'status.interrupted',
  completed: 'status.completed',
  failed: 'status.failed',
} as const
