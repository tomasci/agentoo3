// Fakes for driving the Telegram bot process end to end without a network,
// a database or Redis: a virtual clock, a fake Bot API behind the client's
// `fetch` seam, and an in-memory BotServices. Shared by the
// telegram-bot-*.test.ts files. Import './setup-env' before this.

import type { SessionFileDto } from '../src/features/attachments/schema'
import type { JiraActionDto } from '../src/features/jira/actions-schema'
import type { ProjectDto } from '../src/features/projects/schema'
import type {
  RequestedMode,
  SessionDto,
  SessionMessageDto,
} from '../src/features/sessions/schema'
import type { SessionSummary } from '../src/features/sessions/service'
import {
  BindingConflictError,
  type EndedTurn,
  type TelegramTopic,
  type TelegramUser,
} from '../src/features/telegram/bindings'
import { createTelegramClient, type FetchLike } from '../src/features/telegram/client'
import type { BotContext } from '../src/features/telegram/context'
import type { JiraCard } from '../src/features/telegram/jira-cards-store'
import type { BotLogger, Clock } from '../src/features/telegram/runtime'
import { createChatSender } from '../src/features/telegram/sender'
import type { BotServices, OrchestratorChoice } from '../src/features/telegram/services'
import {
  DEFAULT_POLLER_STATE,
  type PollerState,
  type TelegramSettings,
} from '../src/features/telegram/settings'
import { badRequest, conflict, notFound } from '../src/lib/errors'
import type { SessionEvent } from '../src/lib/events'

export const TOKEN = '123456:TEST-not-a-real-token_abc'
export const BOT_ID = 123456
export const BOT_USERNAME = 'agentoo_test_bot'
export const BASE_URL = 'https://agentoo.example.ts.net'
export const T0 = Date.parse('2026-12-01T12:00:00.000Z')

// --- time --------------------------------------------------------------------

/** Lets every already-scheduled promise continuation, and the fake fetch's own
 * async steps, run. Real macrotask turns, no real waiting. */
export async function flush(rounds = 25): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

export interface FakeClock extends Clock {
  /** Moves virtual time forward, firing due timers in order. */
  advance(ms: number): Promise<void>
  pendingTimers(): number[]
}

export function createFakeClock(start = T0): FakeClock {
  let now = start
  let nextId = 0
  const timers: { id: number; at: number; fn: () => void }[] = []
  const remove = (id: number) => {
    const index = timers.findIndex((timer) => timer.id === id)
    if (index >= 0) timers.splice(index, 1)
  }
  const clock: FakeClock = {
    now: () => now,
    after(ms, fn) {
      const id = nextId++
      timers.push({ id, at: now + Math.max(0, ms), fn })
      return () => remove(id)
    },
    sleep(ms, signal) {
      return new Promise<void>((resolve) => {
        if (signal?.aborted) return resolve()
        const done = () => {
          cancel()
          signal?.removeEventListener('abort', done)
          resolve()
        }
        const cancel = clock.after(ms, done)
        signal?.addEventListener('abort', done, { once: true })
      })
    },
    async advance(ms) {
      const target = now + ms
      for (;;) {
        await flush()
        timers.sort((a, b) => a.at - b.at || a.id - b.id)
        const next = timers[0]
        if (!next || next.at > target) break
        timers.shift()
        now = Math.max(now, next.at)
        next.fn()
      }
      now = target
      await flush()
    },
    pendingTimers: () => timers.map((timer) => timer.at - now),
  }
  return clock
}

/** A deterministic stand-in for the bot's `random` (a 31-bit LCG). */
export function seededRandom(seed = 42): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0
    return (state >>> 1) / 2 ** 31
  }
}

export interface RecordingLog extends BotLogger {
  lines: { level: string; message: string }[]
}

export function recordingLog(): RecordingLog {
  const lines: { level: string; message: string }[] = []
  const at = (level: string) => (message: string) => {
    lines.push({ level, message })
  }
  return { lines, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }
}

// --- a fake Telegram ---------------------------------------------------------

export interface TgCall {
  method: string
  params: Record<string, unknown>
  at: number
}

export interface TgFailure {
  code: number
  description: string
  parameters?: { retry_after?: number }
}

type Rule = {
  method: string
  when: (params: Record<string, unknown>) => boolean
  times: number
  fail: TgFailure
}

/** What counts as the bot saying something to a chat. */
export const SEND_METHODS = new Set([
  'sendMessage',
  'sendMessageDraft',
  'sendChatAction',
  'sendDocument',
  'editMessageText',
  'editMessageReplyMarkup',
  'answerCallbackQuery',
  'createForumTopic',
  'editForumTopic',
  'deleteForumTopic',
  'deleteMessage',
])

export function createFakeTelegram(clock: Clock, opts: { botId?: number; username?: string } = {}) {
  const calls: TgCall[] = []
  const updates: unknown[][] = []
  const rules: Rule[] = []
  const files = new Map<string, Uint8Array>()
  const handlers = new Map<string, (params: Record<string, unknown>) => unknown>()
  let nextMessageId = 1000
  let nextThreadId = 500
  let botId = opts.botId ?? BOT_ID
  /** When on, an empty getUpdates is held like a real long poll. */
  let longPoll = false

  const ok = (result: unknown) => new Response(JSON.stringify({ ok: true, result }))
  const failure = (fail: TgFailure) =>
    new Response(
      JSON.stringify({
        ok: false,
        error_code: fail.code,
        description: fail.description,
        ...(fail.parameters && { parameters: fail.parameters }),
      }),
      { status: fail.code },
    )

  async function bodyOf(init: RequestInit | undefined): Promise<Record<string, unknown>> {
    const body = init?.body
    if (typeof body === 'string') return JSON.parse(body) as Record<string, unknown>
    if (body instanceof FormData) {
      const out: Record<string, unknown> = {}
      for (const [key, value] of body.entries()) {
        if (typeof value === 'string') out[key] = value
        else {
          const file = value as unknown as File
          out[key] = { filename: file.name, text: await file.text() }
        }
      }
      return out
    }
    return {}
  }

  const defaults: Record<string, (params: Record<string, unknown>) => unknown> = {
    getMe: () => ({
      id: botId,
      is_bot: true,
      first_name: 'Agentoo',
      username: opts.username ?? BOT_USERNAME,
    }),
    getUpdates: () => updates.shift() ?? [],
    sendMessage: (params) => ({
      message_id: nextMessageId++,
      ...(typeof params.message_thread_id === 'number' && {
        message_thread_id: params.message_thread_id,
      }),
    }),
    sendDocument: () => ({ message_id: nextMessageId++ }),
    createForumTopic: (params) => ({ message_thread_id: nextThreadId++, name: params.name }),
    getFile: (params) => {
      const id = String(params.file_id)
      return { file_path: `documents/${id}.bin`, file_size: files.get(id)?.byteLength }
    },
  }

  const fetch: FetchLike = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const file = /\/file\/bot[^/]+\/documents\/(.+)\.bin$/.exec(url)
    if (file) {
      const id = decodeURIComponent(file[1] as string)
      calls.push({ method: 'downloadFile', params: { file_id: id }, at: clock.now() })
      const bytes = files.get(id)
      return bytes ? new Response(bytes) : new Response('nope', { status: 404 })
    }
    const match = /\/bot[^/]+\/([A-Za-z]+)$/.exec(url)
    const method = match?.[1] ?? '?'
    const params = await bodyOf(init)
    calls.push({ method, params, at: clock.now() })
    const rule = rules.find((r) => r.method === method && r.times > 0 && r.when(params))
    if (rule) {
      rule.times -= 1
      return failure(rule.fail)
    }
    if (method === 'getUpdates' && longPoll && updates.length === 0) {
      // Like Telegram: hold an empty poll for its timeout (virtual time) or until aborted.
      await clock.sleep(Number(params.timeout ?? 0) * 1000, init?.signal ?? undefined)
    }
    const handler = handlers.get(method) ?? defaults[method]
    return ok(handler ? handler(params) : true)
  }

  return {
    fetch,
    calls,
    files,
    client: (token = TOKEN) => createTelegramClient(token, { fetch }),
    /** Queues one getUpdates answer. */
    queueUpdates(...batch: unknown[]) {
      updates.push(batch)
    },
    /** Makes the next `times` calls of `method` (that match `when`) fail. */
    fail(
      method: string,
      fail: TgFailure,
      times = 1,
      when: (params: Record<string, unknown>) => boolean = () => true,
    ) {
      rules.push({ method, fail, times, when })
    },
    handle(method: string, fn: (params: Record<string, unknown>) => unknown) {
      handlers.set(method, fn)
    },
    setLongPoll(on: boolean) {
      longPoll = on
    },
    setBotId(id: number) {
      botId = id
    },
    of(method: string) {
      return calls.filter((call) => call.method === method)
    },
    sends() {
      return calls.filter((call) => SEND_METHODS.has(call.method))
    },
    clear() {
      calls.length = 0
    },
  }
}

export type FakeTelegram = ReturnType<typeof createFakeTelegram>

// --- data builders -----------------------------------------------------------

export const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
export const PROJECT2_ID = '22222222-2222-4222-8222-222222222222'
export const SESSION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
export const SESSION2_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const JIRA_CONNECTION_ID = '44444444-4444-4444-8444-444444444444'

export function projectDto(p: Partial<ProjectDto> & { id: string; name: string }): ProjectDto {
  return {
    slug: p.name.toLowerCase(),
    source: 'empty',
    remoteUrl: null,
    sourceName: null,
    sshKeyId: null,
    defaultBranch: 'main',
    status: 'ready',
    lastError: null,
    recoveryCommands: null,
    path: `/tmp/projects/${p.id}`,
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(T0).toISOString(),
    ...p,
  }
}

export function sessionDto(p: Partial<SessionDto> & { id: string; projectId: string }): SessionDto {
  return {
    ideaId: null,
    automationId: null,
    title: null,
    status: 'idle',
    orchestrator: 'orchestrator',
    worktreePath: null,
    branch: null,
    baseBranch: null,
    baseSha: null,
    baseNote: null,
    workingDir: '/tmp/wd',
    isolated: false,
    sdkSessionId: null,
    maxBudgetUsd: null,
    lastError: null,
    messageCount: 0,
    totalCostUsd: 0,
    pendingPrompts: 0,
    settledAt: null,
    seenAt: null,
    unchecked: false,
    lastMessageAt: null,
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(T0).toISOString(),
    ...p,
  }
}

// `defaultMode` and the topic's `mode` below are the column defaults of
// migration 0020 ('auto'), so a test that does not choose a mode runs the way a
// new user's topic does.
export function userRow(id: number, p: Partial<TelegramUser> = {}): TelegramUser {
  return {
    telegramUserId: id,
    label: null,
    defaultMode: 'auto',
    displayName: null,
    languageCode: null,
    unreachableAt: null,
    autoLink: false,
    autoLinkAutomations: false,
    autoLinkSince: null,
    createdAt: new Date(T0),
    updatedAt: new Date(T0),
    ...p,
  }
}

export function topicRow(
  p: Partial<TelegramTopic> & { chatId: number; messageThreadId: number },
): TelegramTopic {
  return {
    id: crypto.randomUUID(),
    sessionId: SESSION_ID,
    mode: 'auto',
    lastRelayedSeq: -1,
    statusMessageId: null,
    statusPromptSeq: null,
    createdAt: new Date(T0),
    updatedAt: new Date(T0),
    ...p,
  }
}

export function ended(promptSeq: number, p: Partial<EndedTurn> = {}): EndedTurn {
  return {
    promptSeq,
    promptMessageId: crypto.randomUUID(),
    outcome: 'completed',
    detail: null,
    finalText: `Answer ${promptSeq}`,
    ...p,
  }
}

export function messageDto(
  sessionId: string,
  seq: number,
  type: string,
  payload: unknown,
  p: Partial<SessionMessageDto> = {},
): SessionMessageDto {
  return {
    id: crypto.randomUUID(),
    sessionId,
    seq,
    type,
    parentToolUseId: null,
    title: null,
    pending: false,
    payload,
    files: [],
    createdAt: new Date(T0).toISOString(),
    ...p,
  }
}

/** A session file as the files list returns it: a plain upload, waiting for the next message. */
export function fileDto(
  p: Partial<SessionFileDto> & { sessionId: string; originalFilename: string },
): SessionFileDto {
  return {
    id: crypto.randomUUID(),
    mimeType: 'text/plain',
    sizeBytes: 10,
    checksum: '0'.repeat(64),
    status: 'ready',
    lineCount: null,
    pageCount: null,
    origin: null,
    waiting: true,
    createdAt: new Date(T0).toISOString(),
    ...p,
  }
}

/** A Jira task copy, `AB-1234.md`, with the origin the bot words its line from. */
export function jiraFileDto(
  p: Partial<SessionFileDto> & {
    sessionId: string
    key: string
    summary: string
    status?: string | null
  },
): SessionFileDto {
  const { key, summary, status, ...rest } = p
  return fileDto({
    originalFilename: `${key}.md`,
    mimeType: 'text/markdown',
    origin: {
      kind: 'jira',
      key,
      summary,
      status: status === undefined ? 'In Progress' : status,
      statusCategory: 'indeterminate',
      issueType: 'Bug',
      url: `https://acme.atlassian.net/browse/${key}`,
      issueUpdatedAt: null,
      fetchedAt: new Date(T0).toISOString(),
    },
    ...rest,
  })
}

export const toolUseEvent = (
  sessionId: string,
  seq: number,
  name: string,
  input: unknown,
): SessionEvent => ({
  kind: 'message',
  sessionId,
  seq,
  message: messageDto(sessionId, seq, 'assistant', {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: `tu_${seq}`, name, input }] },
  }),
})

export const statusEvent = (sessionId: string, status: string): SessionEvent => ({
  kind: 'status',
  sessionId,
  status,
})

export const turnEvent = (
  sessionId: string,
  promptSeq: number,
  outcome: Extract<SessionEvent, { kind: 'turn' }>['outcome'],
): SessionEvent => ({
  kind: 'turn',
  sessionId,
  promptMessageId: crypto.randomUUID(),
  promptSeq,
  outcome,
  detail: null,
})

// --- in-memory services ------------------------------------------------------

/** Service functions that change something. Reads are not in here. */
export const WRITE_FNS = new Set([
  'bindings.advanceCursor',
  'bindings.bindTopic',
  'bindings.clearStatusMessage',
  'bindings.dropBinding',
  'bindings.markUnreachable',
  'bindings.rewindToOpenTurns',
  'bindings.setStatusMessage',
  'bindings.setTopicMode',
  'bindings.touchUser',
  'sessions.createSession',
  'sessions.interruptSession',
  'sessions.sendMessage',
  'sessions.updateSession',
  'attachments.uploadFile',
  'jiraActions.sendDraft',
  'jiraActions.discardDraft',
  'jiraCards.placeCard',
  'jiraCards.setCardShown',
  'jiraCards.dropCard',
  'settings.writePollerState',
])

export interface ServiceCall {
  fn: string
  args: unknown[]
}

/** An automation firing, what `newSessions.automationSessionIds` and
 * `openAutomationDispatches` read (the run row joined to its automation's project). */
export interface FakeAutomationRun {
  projectId: string
  sessionId: string | null
  status: 'dispatching' | 'dispatched' | 'failed'
  startedAt: Date
}

/** A `session_compactions` row, what the compaction reads join against `sessions`. */
export interface FakeCompaction {
  id: string
  sourceSessionId: string
  resultSessionId: string | null
  status: 'pending' | 'running' | 'succeeded' | 'failed'
  finishedAt: Date | null
}

/** `(ms, id)` order, the order the real queries walk (uuids compare like their
 * lowercase hex text). */
const byTimeThenId = (aMs: number, aId: string, bMs: number, bId: string): number =>
  aMs - bMs || (aId < bId ? -1 : aId > bId ? 1 : 0)

export function createWorld(
  init: {
    settings?: Partial<TelegramSettings>
    /** What `sessions.createSession` stamps as `createdAt`; T0 if absent. */
    now?: () => number
  } = {},
) {
  const now = init.now ?? (() => T0)
  const calls: ServiceCall[] = []
  /** Automation runs and compactions, read through `services.newSessions`. */
  const automationRuns: FakeAutomationRun[] = []
  const compactions: FakeCompaction[] = []
  const users = new Map<number, TelegramUser>()
  const topics = new Map<string, TelegramTopic>()
  const sessions = new Map<string, SessionDto>()
  const projects: ProjectDto[] = []
  const turns = new Map<string, EndedTurn[]>()
  const lastFinal = new Map<string, EndedTurn>()
  const maxSeq = new Map<string, number>()
  /** Each session's stored transcript, what `sessions.listMessages` reads. */
  const transcripts = new Map<string, SessionMessageDto[]>()
  /** What `bindings.openTurnPromptSeq` answers, by session; absent is null. */
  const openPrompts = new Map<string, number>()
  /** Each session's files, what `attachments.listFiles` answers. `sendMessage` takes the
   * waiting ones, like the real one (a message claims what waits for it). */
  const files = new Map<string, SessionFileDto[]>()
  /** Projects with a Jira connection, what `jira.getProjectJira` answers. */
  const jiraProjects = new Set<string>()
  /** The agent's Jira actions by session, what `jiraActions.listActions` answers.
   * `sendDraft` and `discardDraft` change them like the real ones; a draft id in
   * `jiraRefusals` is refused with that error instead. */
  const jiraActions = new Map<string, JiraActionDto[]>()
  const jiraRefusals = new Map<string, unknown>()
  /** The bot's Jira cards: what `jiraCards` stores (chat and thread are read
   * off the topic, as the real query joins them). */
  const jiraCards: Omit<JiraCard, 'chatId' | 'messageThreadId'>[] = []
  let nextCard = 1
  const agents: OrchestratorChoice[] = [{ name: 'orchestrator', description: 'Default' }]
  const uploads: { sessionId: string; name: string; bytes: number; mime?: string }[] = []
  /** Errors the next call of a service function throws, by "area.fn". */
  const throws = new Map<string, unknown[]>()
  let settings: TelegramSettings = {
    enabled: true,
    botToken: TOKEN,
    botId: BOT_ID,
    botUsername: BOT_USERNAME,
    publicBaseUrl: BASE_URL,
    // The stored default; a test sets 'commands' through init.settings or patchSettings.
    menuButton: 'app',
    showThoughts: true,
    enabledAt: new Date(T0 - 3_600_000).toISOString(),
    updatedAt: new Date(T0 - 1_000).toISOString(),
    ...init.settings,
  }
  let poller: PollerState | null = null
  let subscriber: {
    wants: (sessionId: string) => boolean
    onEvent: (sessionId: string, event: SessionEvent) => void
  } | null = null

  /** Holds a service function's calls (matching `when`) until released. */
  const gates: { fn: string; when: (args: unknown[]) => boolean; open: Promise<void> }[] = []

  function record(fn: string, args: unknown[]): void {
    calls.push({ fn, args })
    const queue = throws.get(fn)
    if (queue && queue.length > 0) throw queue.shift()
  }

  async function gated(fn: string, args: unknown[]): Promise<void> {
    for (const gate of gates) if (gate.fn === fn && gate.when(args)) await gate.open
  }

  /** The succeeded compactions whose two sessions both still exist, joined
   * like new-sessions.ts's finishedCompactions(). */
  const finished = () =>
    compactions.flatMap((c) => {
      const result = c.resultSessionId ? sessions.get(c.resultSessionId) : undefined
      const source = sessions.get(c.sourceSessionId)
      if (c.status !== 'succeeded' || !c.finishedAt || !result || !source) return []
      return [
        {
          id: c.id,
          sourceSessionId: c.sourceSessionId,
          sourceTitle: source.title,
          resultSessionId: result.id,
          resultProjectId: result.projectId,
          resultTitle: result.title,
          resultCreatedAt: new Date(result.createdAt),
          finishedAt: c.finishedAt,
        },
      ]
    })

  const summary = (s: SessionDto): SessionSummary => ({
    id: s.id,
    title: s.title,
    status: s.status,
    totalCostUsd: s.totalCostUsd,
    unchecked: false,
  })

  const services: BotServices = {
    bindings: {
      async advanceCursor(topicId: string, seq: number) {
        record('bindings.advanceCursor', [topicId, seq])
        const topic = topics.get(topicId)
        if (topic && topic.lastRelayedSeq < seq) topic.lastRelayedSeq = seq
      },
      async bindTopic(chatId: number, threadId: number, sessionId: string, mode: RequestedMode) {
        record('bindings.bindTopic', [chatId, threadId, sessionId, mode])
        const byThread = [...topics.values()].find(
          (t) => t.chatId === chatId && t.messageThreadId === threadId,
        )
        if (byThread?.sessionId === sessionId) return byThread
        if (byThread) throw new BindingConflictError('thread already bound')
        if ([...topics.values()].some((t) => t.chatId === chatId && t.sessionId === sessionId)) {
          throw new BindingConflictError('session already has a topic here')
        }
        const row = topicRow({
          chatId,
          messageThreadId: threadId,
          sessionId,
          mode,
          lastRelayedSeq: maxSeq.get(sessionId) ?? -1,
        })
        topics.set(row.id, row)
        return row
      },
      async bindingsForSession(sessionId: string) {
        record('bindings.bindingsForSession', [sessionId])
        return [...topics.values()].filter((t) => t.sessionId === sessionId).map((t) => ({ ...t }))
      },
      async boundSessionIds() {
        record('bindings.boundSessionIds', [])
        return new Set(
          [...topics.values()].flatMap((t) => (t.sessionId === null ? [] : [t.sessionId])),
        )
      },
      async clearStatusMessage(topicId: string, onlyMessageId?: number) {
        const args = onlyMessageId === undefined ? [topicId] : [topicId, onlyMessageId]
        record('bindings.clearStatusMessage', args)
        await gated('bindings.clearStatusMessage', args)
        const topic = topics.get(topicId)
        if (!topic) return
        if (onlyMessageId !== undefined && topic.statusMessageId !== onlyMessageId) return
        topic.statusMessageId = null
        topic.statusPromptSeq = null
      },
      async dropBinding(topicId: string) {
        record('bindings.dropBinding', [topicId])
        topics.delete(topicId)
      },
      async endedTurnsSince(sessionId: string, afterSeq: number) {
        record('bindings.endedTurnsSince', [sessionId, afterSeq])
        return (turns.get(sessionId) ?? []).filter((turn) => turn.promptSeq > afterSeq)
      },
      async firstPromptAfter(sessionId: string, afterSeq: number) {
        record('bindings.firstPromptAfter', [sessionId, afterSeq])
        // Like the query: the lowest prompt seq past `afterSeq`, whatever its age or state.
        const seqs = (transcripts.get(sessionId) ?? [])
          .filter((m) => m.type === 'prompt' && m.seq > afterSeq)
          .map((m) => m.seq)
        return seqs.length === 0 ? null : Math.min(...seqs)
      },
      async findBySession(chatId: number, sessionId: string) {
        record('bindings.findBySession', [chatId, sessionId])
        const row = [...topics.values()].find(
          (t) => t.chatId === chatId && t.sessionId === sessionId,
        )
        return row ? { ...row } : null
      },
      async findByThread(chatId: number, threadId: number) {
        record('bindings.findByThread', [chatId, threadId])
        const row = [...topics.values()].find(
          (t) => t.chatId === chatId && t.messageThreadId === threadId,
        )
        return row ? { ...row } : null
      },
      async findTopicById(topicId: string) {
        record('bindings.findTopicById', [topicId])
        const row = topics.get(topicId)
        return row ? { ...row } : null
      },
      async getUser(id: number) {
        record('bindings.getUser', [id])
        return users.get(id) ?? null
      },
      async isAllowed(userId: number) {
        record('bindings.isAllowed', [userId])
        return users.has(userId)
      },
      async lastFinalAnswer(sessionId: string) {
        record('bindings.lastFinalAnswer', [sessionId])
        return lastFinal.get(sessionId) ?? null
      },
      async listAllowedUsers() {
        record('bindings.listAllowedUsers', [])
        return [...users.values()]
      },
      async listBindings() {
        record('bindings.listBindings', [])
        return [...topics.values()].filter((t) => t.sessionId !== null).map((t) => ({ ...t }))
      },
      async listTombstones() {
        record('bindings.listTombstones', [])
        return [...topics.values()].filter((t) => t.sessionId === null).map((t) => ({ ...t }))
      },
      async markUnreachable(chatId: number) {
        record('bindings.markUnreachable', [chatId])
        const user = users.get(chatId)
        if (user && user.unreachableAt === null) user.unreachableAt = new Date()
      },
      async openTurnPromptSeq(sessionId: string) {
        record('bindings.openTurnPromptSeq', [sessionId])
        return openPrompts.get(sessionId) ?? null
      },
      async rewindToOpenTurns(topicId: string) {
        record('bindings.rewindToOpenTurns', [topicId])
      },
      async setStatusMessage(topicId: string, messageId: number, promptSeq: number | null) {
        record('bindings.setStatusMessage', [topicId, messageId, promptSeq])
        const topic = topics.get(topicId)
        if (!topic) return
        topic.statusMessageId = messageId
        topic.statusPromptSeq = promptSeq
      },
      async setTopicMode(topicId: string, mode: RequestedMode) {
        record('bindings.setTopicMode', [topicId, mode])
        const topic = topics.get(topicId)
        if (topic) topic.mode = mode
      },
      async touchUser(
        id: number,
        input: { displayName: string | null; languageCode?: string | null },
      ) {
        record('bindings.touchUser', [id, input])
        const user = users.get(id)
        if (!user) return
        user.displayName = input.displayName
        if (input.languageCode) user.languageCode = input.languageCode
        user.unreachableAt = null
      },
    },
    sessions: {
      async createSession(projectId, input) {
        record('sessions.createSession', [projectId, input])
        const session = sessionDto({
          id: crypto.randomUUID(),
          projectId,
          title: input.title ?? null,
          orchestrator: input.orchestrator,
          createdAt: new Date(now()).toISOString(),
        })
        sessions.set(session.id, session)
        return session
      },
      async getSessionLocation(id: string) {
        record('sessions.getSessionLocation', [id])
        const session = sessions.get(id)
        if (!session) throw notFound('Session')
        return { id, projectId: session.projectId, worktreePath: session.worktreePath }
      },
      async interruptSession(id: string) {
        record('sessions.interruptSession', [id])
        const session = sessions.get(id)
        if (!session) throw notFound('Session')
        if (session.status !== 'running' && session.status !== 'queued') {
          throw conflict(`Session is "${session.status}", not running`)
        }
        return session
      },
      async listMessages(sessionId: string, after = -1) {
        record('sessions.listMessages', [sessionId, after])
        if (!sessions.has(sessionId)) throw notFound('Session')
        return (transcripts.get(sessionId) ?? [])
          .filter((m) => m.seq > after)
          .sort((a, b) => a.seq - b.seq)
          .map((m) => ({ ...m }))
      },
      async listSessions(projectId: string) {
        record('sessions.listSessions', [projectId])
        return [...sessions.values()].filter((s) => s.projectId === projectId)
      },
      async sendMessage(sessionId: string, text: string, mode?: RequestedMode) {
        record('sessions.sendMessage', [sessionId, text, mode])
        if (!sessions.has(sessionId)) throw notFound('Session')
        const waiting = (files.get(sessionId) ?? []).filter((file) => file.waiting)
        // The real rule: a message with no text needs something to carry.
        if (text.trim() === '' && waiting.length === 0) {
          throw badRequest('Write a message or attach a file or task')
        }
        for (const file of waiting) file.waiting = false
        const seq = (maxSeq.get(sessionId) ?? -1) + 1
        maxSeq.set(sessionId, seq)
        return messageDto(sessionId, seq, 'prompt', { text }, { pending: true })
      },
      async sessionSummariesFor(ids: string[]) {
        record('sessions.sessionSummariesFor', [ids])
        const out = new Map<string, SessionSummary>()
        for (const id of ids) {
          const session = sessions.get(id)
          if (session) out.set(id, summary(session))
        }
        return out
      },
      async updateSession(id, input) {
        record('sessions.updateSession', [id, input])
        const session = sessions.get(id)
        if (!session) throw notFound('Session')
        if (input.title !== undefined) session.title = input.title
        return session
      },
    },
    newSessions: {
      async listSessionsAfter(after, until, limit) {
        record('newSessions.listSessionsAfter', [after, until, limit])
        const afterMs = Date.parse(after.createdAt)
        return [...sessions.values()]
          .map((s) => ({
            id: s.id,
            projectId: s.projectId,
            title: s.title,
            createdAt: new Date(s.createdAt),
          }))
          .filter(
            (s) =>
              byTimeThenId(s.createdAt.getTime(), s.id, afterMs, after.id) > 0 &&
              s.createdAt.getTime() <= until.getTime(),
          )
          .sort((a, b) => byTimeThenId(a.createdAt.getTime(), a.id, b.createdAt.getTime(), b.id))
          .slice(0, limit)
      },
      async automationSessionIds(sessionIds: string[]) {
        record('newSessions.automationSessionIds', [sessionIds])
        return new Set(
          automationRuns.flatMap((run) =>
            run.sessionId !== null && sessionIds.includes(run.sessionId) ? [run.sessionId] : [],
          ),
        )
      },
      async openAutomationDispatches() {
        record('newSessions.openAutomationDispatches', [])
        return automationRuns
          .filter((run) => run.status === 'dispatching' && run.sessionId === null)
          .map((run) => ({ projectId: run.projectId, startedAt: run.startedAt }))
      },
      async listFinishedCompactionsAfter(after, until, limit) {
        record('newSessions.listFinishedCompactionsAfter', [after, until, limit])
        const afterMs = Date.parse(after.finishedAt)
        return finished()
          .filter(
            (c) =>
              byTimeThenId(c.finishedAt.getTime(), c.id, afterMs, after.id) > 0 &&
              c.finishedAt.getTime() <= until.getTime(),
          )
          .sort((a, b) => byTimeThenId(a.finishedAt.getTime(), a.id, b.finishedAt.getTime(), b.id))
          .slice(0, limit)
      },
      async findCompactionByResult(resultSessionId: string) {
        record('newSessions.findCompactionByResult', [resultSessionId])
        return finished().find((c) => c.resultSessionId === resultSessionId) ?? null
      },
    },
    projects: {
      async getProject(id: string) {
        record('projects.getProject', [id])
        const project = projects.find((p) => p.id === id)
        if (!project) throw notFound('Project')
        return project
      },
      async listProjects() {
        record('projects.listProjects', [])
        return [...projects]
      },
    },
    attachments: {
      async uploadFile(sessionId, originalFilename, body, declaredType, sizeHint) {
        record('attachments.uploadFile', [sessionId, originalFilename, declaredType, sizeHint])
        const bytes = (await new Response(body).arrayBuffer()).byteLength
        uploads.push({ sessionId, name: originalFilename, bytes, mime: declaredType })
        const dto = fileDto({
          sessionId,
          originalFilename,
          mimeType: declaredType ?? 'application/octet-stream',
          sizeBytes: bytes,
        })
        files.set(sessionId, [...(files.get(sessionId) ?? []), dto])
        return dto
      },
      async listFiles(sessionId: string) {
        record('attachments.listFiles', [sessionId])
        if (!sessions.has(sessionId)) throw notFound('Session')
        const list = (files.get(sessionId) ?? []).map((file) => ({ ...file }))
        return {
          // Newest first, as the real list is.
          files: list.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)),
          usage: { fileCount: list.length, sizeBytes: 0, maxFiles: 100, maxSessionBytes: 1 << 30 },
        }
      },
    },
    jira: {
      async getProjectJira(projectId: string) {
        record('jira.getProjectJira', [projectId])
        if (!projects.some((p) => p.id === projectId)) throw notFound('Project')
        const connected = jiraProjects.has(projectId)
        return {
          connectionId: connected ? JIRA_CONNECTION_ID : null,
          connection: connected
            ? {
                id: JIRA_CONNECTION_ID,
                name: 'Acme',
                baseUrl: 'https://acme.atlassian.net',
                accountName: null,
                lastError: null,
              }
            : null,
          projectKeys: [],
          defaultJql: null,
          agentChanges: true,
          agentInstructions: null,
        }
      },
    },
    jiraActions: {
      async listActions(sessionId: string) {
        record('jiraActions.listActions', [sessionId])
        return (jiraActions.get(sessionId) ?? []).map((a) => structuredClone(a))
      },
      async sendDraft(sessionId: string, actionId: string, actor: 'agent' | 'user') {
        record('jiraActions.sendDraft', [sessionId, actionId, actor])
        const action = jiraActions.get(sessionId)?.find((a) => a.id === actionId)
        if (!action) throw notFound('Jira action')
        if (action.state !== 'draft') throw conflict('This draft was already sent')
        const refusal = jiraRefusals.get(actionId)
        if (refusal) {
          action.error = (refusal as Error).message
          throw refusal
        }
        const key = typeof action.request.key === 'string' ? action.request.key : 'AB-101'
        const url = `https://acme.atlassian.net/browse/${key}`
        action.state = 'done'
        action.sentBy = actor
        action.error = null
        action.result = {
          key,
          url,
          summary: typeof action.request.summary === 'string' ? action.request.summary : 'Task',
          status: 'To Do',
          statusCategory: 'new',
          fileId: null,
          ...(action.kind === 'comment' && {
            commentId: '10001',
            commentUrl: `${url}?focusedCommentId=10001`,
          }),
        }
        return structuredClone(action)
      },
      async discardDraft(sessionId: string, actionId: string, actor: 'agent' | 'user' = 'user') {
        record('jiraActions.discardDraft', [sessionId, actionId, actor])
        const action = jiraActions.get(sessionId)?.find((a) => a.id === actionId)
        if (!action) throw notFound('Jira action')
        if (action.state !== 'draft') throw conflict('This draft was discarded')
        action.state = 'discarded'
        return structuredClone(action)
      },
    },
    jiraCards: {
      async cardsForSession(sessionId: string) {
        record('jiraCards.cardsForSession', [sessionId])
        return jiraCards.flatMap((card) => {
          const topic = topics.get(card.topicId)
          if (!topic || topic.sessionId !== sessionId) return []
          return [{ ...card, chatId: topic.chatId, messageThreadId: topic.messageThreadId }]
        })
      },
      async placeCard(card) {
        record('jiraCards.placeCard', [card])
        const existing = jiraCards.find(
          (c) => c.topicId === card.topicId && c.actionId === card.actionId,
        )
        if (existing) {
          const previous = existing.messageId
          // Moves to the end, as the real row's createdAt does.
          jiraCards.splice(jiraCards.indexOf(existing), 1)
          jiraCards.push({ ...existing, ...card, createdAt: new Date(now()) })
          return { previousMessageId: previous === card.messageId ? null : previous }
        }
        jiraCards.push({ id: `card-${nextCard++}`, ...card, createdAt: new Date(now()) })
        return { previousMessageId: null }
      },
      async setCardShown(id: string, shown: string) {
        record('jiraCards.setCardShown', [id])
        const card = jiraCards.find((c) => c.id === id)
        if (card) card.shown = shown
      },
      async dropCard(id: string) {
        record('jiraCards.dropCard', [id])
        const at = jiraCards.findIndex((c) => c.id === id)
        if (at >= 0) jiraCards.splice(at, 1)
      },
    },
    agents: {
      async listOrchestrators() {
        record('agents.listOrchestrators', [])
        return [...agents]
      },
    },
    settings: {
      async readPollerState() {
        record('settings.readPollerState', [])
        return poller ? { ...poller } : null
      },
      async readTelegramSettings() {
        record('settings.readTelegramSettings', [])
        return { ...settings }
      },
      async writePollerState(patch: Partial<PollerState>) {
        record('settings.writePollerState', [patch])
        await gated('settings.writePollerState', [patch])
        poller = { ...(poller ?? DEFAULT_POLLER_STATE), ...patch }
        return { ...poller }
      },
    },
    subscribe(wants, onEvent) {
      subscriber = { wants, onEvent }
      return () => {
        subscriber = null
      }
    },
  }

  return {
    services,
    calls,
    users,
    topics,
    sessions,
    projects,
    turns,
    lastFinal,
    maxSeq,
    transcripts,
    openPrompts,
    agents,
    uploads,
    files,
    jiraProjects,
    jiraActions,
    jiraRefusals,
    jiraCards,
    throws,
    automationRuns,
    compactions,
    get settings() {
      return settings
    },
    patchSettings(patch: Partial<TelegramSettings>) {
      settings = { ...settings, ...patch }
    },
    get poller() {
      return poller
    },
    set poller(value: PollerState | null) {
      poller = value
    },
    get subscribed() {
      return subscriber !== null
    },
    /** Publishes an event the way the Redis subscription would. */
    emit(sessionId: string, event: SessionEvent): boolean {
      if (!subscriber?.wants(sessionId)) return false
      subscriber.onEvent(sessionId, event)
      return true
    },
    callsOf(fn: string) {
      return calls.filter((call) => call.fn === fn)
    },
    writes() {
      return calls.filter((call) => WRITE_FNS.has(call.fn))
    },
    /** Blocks matching calls of `fn` until the returned function is called. */
    gate(fn: string, when: (args: unknown[]) => boolean = () => true): () => void {
      let release = () => {}
      const open = new Promise<void>((resolve) => {
        release = resolve
      })
      gates.push({ fn, when, open })
      return release
    },
    failNext(fn: string, error: unknown) {
      const queue = throws.get(fn) ?? []
      queue.push(error)
      throws.set(fn, queue)
    },
  }
}

export type World = ReturnType<typeof createWorld>

/** A BotContext over the fakes, for driving outbound/inbound/allowlist directly. */
export function createContext(
  world: World,
  tg: FakeTelegram,
  clock: FakeClock,
  p: Partial<Pick<BotContext, 'botUsername' | 'publicBaseUrl' | 'random' | 'showThoughts'>> = {},
): BotContext & { log: RecordingLog } {
  return {
    client: tg.client(),
    sender: createChatSender({ clock }),
    services: world.services,
    clock,
    log: recordingLog(),
    botUsername: BOT_USERNAME,
    publicBaseUrl: BASE_URL,
    showThoughts: true,
    random: seededRandom(),
    ...p,
  }
}

// --- updates -----------------------------------------------------------------

export const ALICE = {
  id: 7001,
  is_bot: false,
  first_name: 'Alice',
  last_name: 'Liddell',
  username: 'alice',
  language_code: 'en',
}
export const BORIS = {
  id: 7002,
  is_bot: false,
  first_name: 'Борис',
  username: 'boris',
  language_code: 'ru-RU',
}
export const MALLORY = {
  id: 6666,
  is_bot: false,
  first_name: 'Mallory',
  username: 'mallory',
  language_code: 'en',
}

type From = typeof ALICE | typeof BORIS | typeof MALLORY

let messageCounter = 1

export function message(
  from: From,
  p: {
    text?: string
    thread?: number
    chat?: { id: number; type: string }
    date?: number
    [key: string]: unknown
  } = {},
): Record<string, unknown> {
  const { thread, chat, date, ...rest } = p
  return {
    message_id: messageCounter++,
    date: date ?? Math.floor(T0 / 1000),
    chat: chat ?? { id: from.id, type: 'private' },
    from,
    ...(thread !== undefined && { message_thread_id: thread, is_topic_message: true }),
    ...rest,
  }
}

export const update = (updateId: number, body: Record<string, unknown>) => ({
  update_id: updateId,
  ...body,
})

export function callback(
  from: From,
  data: string,
  p: { chatId?: number; messageId?: number; thread?: number } = {},
): Record<string, unknown> {
  return {
    callback_query: {
      id: `cb${messageCounter++}`,
      from,
      data,
      message: {
        message_id: p.messageId ?? 900,
        chat: { id: p.chatId ?? from.id },
        ...(p.thread !== undefined && { message_thread_id: p.thread }),
      },
    },
  }
}

/** Every callback_data in an inline keyboard, flattened. */
export function callbackDataOf(params: Record<string, unknown>): string[] {
  const markup = params.reply_markup as
    | { inline_keyboard: { callback_data?: string; web_app?: { url: string } }[][] }
    | undefined
  return (markup?.inline_keyboard ?? [])
    .flat()
    .flatMap((b) => (b.callback_data ? [b.callback_data] : []))
}

export function buttonsOf(
  params: Record<string, unknown>,
): { text: string; callback_data?: string; web_app?: { url: string }; url?: string }[] {
  const markup = params.reply_markup as
    | { inline_keyboard: { text: string; callback_data?: string; web_app?: { url: string } }[][] }
    | undefined
  return (markup?.inline_keyboard ?? []).flat()
}

// --- checkers ----------------------------------------------------------------

export const ALLOWED_TAGS = new Set(['b', 'i', 's', 'u', 'a', 'code', 'pre', 'tg-spoiler', 'blockquote'])

/** Null when `html` is a well-formed Telegram HTML fragment, else why not. */
export function htmlProblem(html: string): string | null {
  const stack: string[] = []
  let i = 0
  while (i < html.length) {
    const ch = html[i] as string
    if (ch === '<') {
      const tag = /^<(\/?)([a-z][a-z0-9-]*)((?:\s[^<>]*)?)>/.exec(html.slice(i))
      if (!tag) return `bare "<" at ${i}: ${JSON.stringify(html.slice(i, i + 20))}`
      const [whole, slash, name] = tag as unknown as [string, string, string]
      if (!ALLOWED_TAGS.has(name)) return `tag <${name}> Telegram does not know`
      if (slash) {
        if (stack.pop() !== name) return `</${name}> closes nothing open at ${i}`
      } else stack.push(name)
      i += whole.length
      continue
    }
    if (ch === '>') return `bare ">" at ${i}`
    if (ch === '&') {
      const entity = /^&(?:amp|lt|gt|quot|#\d+|#x[0-9a-fA-F]+);/.exec(html.slice(i))
      if (!entity) return `broken entity at ${i}: ${JSON.stringify(html.slice(i, i + 10))}`
      i += entity[0].length
      continue
    }
    const code = html.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = html.charCodeAt(i + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return `lone high surrogate at ${i}`
      i += 2
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) return `lone low surrogate at ${i}`
    i += 1
  }
  return stack.length === 0 ? null : `unclosed: ${stack.join(',')}`
}
