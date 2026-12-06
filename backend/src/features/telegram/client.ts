// A small typed client for the Telegram Bot API, over raw `fetch`.
//
// Used by the API process (to check a token on save) and by the bot process
// (everything else), so it imports nothing from the app: no db, no env, no
// logger. A caller that needs a log line writes one from the error it catches.
//
// THE TOKEN IS IN THE URL PATH (`/bot<token>/<method>`), so nothing here ever
// puts a URL, a request, or an underlying fetch error into a message or a
// `cause`: a fetch failure's own message can carry the URL, and an error with
// the original attached would hand it to whoever logs `error.cause`. Errors
// are rebuilt from facts that cannot contain it (a method name, a status, an
// error name), and Telegram's own text goes through `redactBotToken`.

import { z } from 'zod'

const DEFAULT_BASE_URL = 'https://api.telegram.org'

/** Ordinary calls. Long enough for a slow Telegram, short enough that a hung
 * connection does not stall a poller loop for minutes. */
const DEFAULT_TIMEOUT_MS = 30_000

/** Uploads and downloads move up to tens of MB, which a 30s budget does not
 * cover on a slow link. */
const FILE_TIMEOUT_MS = 120_000

/** Added to getUpdates' `timeout` so the fetch outlives Telegram's own
 * long-poll window: an empty poll legitimately answers just after `timeout`. */
const LONG_POLL_MARGIN_MS = 15_000

// --- token hygiene ---------------------------------------------------------------

/**
 * Whether `token` is made only of what a Telegram token is made of (digits, a
 * colon, then letters, digits, `_` and `-`). Deliberately a charset check, not
 * the full `<id>:<35 chars>` shape: Telegram is the judge of whether a token is
 * real, and this exists to keep a `/`, `?` or `..` out of the URL path the
 * token is spliced into.
 */
export function hasBotTokenCharset(token: string): boolean {
  return /^[A-Za-z0-9:_-]+$/.test(token)
}

// `/bot<id>:<secret>`, however the rest of the URL is spelled.
const BOT_PATH = /\/bot\d+:[A-Za-z0-9_-]+/g

/**
 * `text` with the bot token removed: the given token wherever it appears
 * (percent-encoded or not), and any other `/bot<id>:<secret>` path segment, so
 * a message that quotes a URL for a *different* token is covered too.
 */
export function redactBotToken(text: string, token?: string): string {
  let out = text
  if (token) {
    for (const form of new Set([token, encodeURIComponent(token)])) {
      out = out.split(form).join('<redacted>')
    }
  }
  return out.replace(BOT_PATH, '/bot<redacted>')
}

// --- errors ----------------------------------------------------------------------

/** What Telegram put in `parameters` of a failed response. */
interface ErrorParameters {
  retry_after?: number
  migrate_to_chat_id?: number
}

/**
 * Telegram answered, and the answer was "no" (`ok: false`).
 *
 * The `is*` flags are plain properties rather than getters so they survive
 * being spread, logged or matched on. They are derived from the code and the
 * description text, which is the only thing Telegram gives to tell apart, say,
 * a deleted topic from any other 400.
 */
export class TelegramApiError extends Error {
  readonly method: string
  /** Telegram's `error_code`; the HTTP status if it sent none. */
  readonly code: number
  readonly description: string
  /** Seconds Telegram asks us to wait (429), when it said. */
  readonly retryAfter?: number
  /** The supergroup id a group was migrated to, when it said. */
  readonly migrateToChatId?: number
  /** 400 "message thread not found": the topic was deleted in Telegram. */
  readonly isThreadNotFound: boolean
  /** 403: the user blocked the bot (or removed it from the chat). */
  readonly isBlocked: boolean
  /** 409: another getUpdates poller (or a webhook) holds this bot. */
  readonly isConflict: boolean
  /** 400 "message is not modified": an edit that changed nothing. */
  readonly isNotModified: boolean
  /** 400 "can't parse entities": the text did not parse in its parse_mode. */
  readonly isParseError: boolean
  /** 400 "message to edit not found" (or to delete): the message was deleted, or
   * is one Telegram will no longer let the bot touch. */
  readonly isMessageGone: boolean
  /** 401, or 404: Telegram does not know this token. A token of the wrong
   * shape gets a 404 rather than a 401. */
  readonly isInvalidToken: boolean

  constructor(
    method: string,
    code: number,
    description: string,
    parameters?: ErrorParameters,
    token?: string,
  ) {
    const clean = redactBotToken(description, token)
    super(`Telegram ${method} failed: ${code} ${clean}`)
    this.name = 'TelegramApiError'
    this.method = method
    this.code = code
    this.description = clean
    this.retryAfter = parameters?.retry_after
    this.migrateToChatId = parameters?.migrate_to_chat_id
    this.isThreadNotFound = code === 400 && /thread not found/i.test(clean)
    this.isBlocked = code === 403
    this.isConflict = code === 409
    this.isNotModified = code === 400 && /message is not modified/i.test(clean)
    this.isParseError = code === 400 && /can't parse entities/i.test(clean)
    this.isMessageGone =
      code === 400 &&
      /message to (edit|delete) not found|message can't be (edited|deleted)/i.test(clean)
    this.isInvalidToken = code === 401 || code === 404
  }
}

/**
 * Why no usable answer came back:
 *  - `network`: the request never completed (DNS, refused, reset).
 *  - `timeout`: it ran past this client's own time limit.
 *  - `aborted`: the caller's `signal` fired. Not a failure; a poller shutting
 *    down aborts its in-flight getUpdates on purpose.
 *  - `bad_response`: something answered, but not with a Bot API envelope of
 *    the shape the method promises (an HTML error page from a proxy, say).
 */
export type TelegramNetworkErrorKind = 'network' | 'timeout' | 'aborted' | 'bad_response'

export class TelegramNetworkError extends Error {
  readonly method: string
  readonly kind: TelegramNetworkErrorKind

  /** `detail` must already be safe to print: callers build it from error
   * names and status codes, never from a fetch error's own message. */
  constructor(method: string, kind: TelegramNetworkErrorKind, detail: string) {
    super(`Telegram ${method} ${detail}`)
    this.name = 'TelegramNetworkError'
    this.method = method
    this.kind = kind
  }
}

// --- the wire envelope -----------------------------------------------------------

const envelopeSchema = z.looseObject({
  ok: z.boolean(),
  result: z.unknown().optional(),
  error_code: z.number().optional(),
  description: z.string().optional(),
  parameters: z
    .looseObject({
      retry_after: z.number().optional(),
      migrate_to_chat_id: z.number().optional(),
    })
    .optional(),
})

// --- results we read -------------------------------------------------------------
//
// Each is loose: Telegram adds fields with every Bot API version, and a client
// that rejected unknown ones would break on the next release. Only what the bot
// acts on is required.

export const botInfoSchema = z.looseObject({
  id: z.number().int(),
  first_name: z.string(),
  // Optional in BotFullInfo (Bot API 10.x), though every bot has had one so far.
  username: z.string().optional(),
  has_topics_enabled: z.boolean().optional(),
  allows_users_to_create_topics: z.boolean().optional(),
  has_topic_sidebar: z.boolean().optional(),
})
export type BotInfo = z.infer<typeof botInfoSchema>

/** The part of a sent Message anything reads back: where it landed. */
export const sentMessageSchema = z.looseObject({
  message_id: z.number().int(),
  message_thread_id: z.number().int().optional(),
})
export type SentMessage = z.infer<typeof sentMessageSchema>

export const forumTopicSchema = z.looseObject({
  message_thread_id: z.number().int(),
  name: z.string(),
})
export type ForumTopic = z.infer<typeof forumTopicSchema>

export const fileInfoSchema = z.looseObject({
  // Optional in Telegram's own File object, but there is nothing to download
  // without it, so a response lacking it is a bad one.
  file_path: z.string(),
  file_size: z.number().optional(),
})
export type FileInfo = z.infer<typeof fileInfoSchema>

// --- updates ---------------------------------------------------------------------
//
// Only the parts of `Update` the bot reads. The permissiveness is deliberate and
// has one limit: unknown fields never break parsing, and a malformed *optional
// attachment* (photo, document, forum_topic_created) is dropped rather than
// taking the whole message with it, but a missing field the bot needs to route
// the update at all (ids, chat, sender) makes the update unparseable.

const chatRefSchema = z.looseObject({ id: z.number().int() })

const chatSchema = z.looseObject({ id: z.number().int(), type: z.string() })

/** Telegram's `User`. Named for the API so it does not read as an allowlist row. */
export const telegramApiUserSchema = z.looseObject({
  id: z.number().int(),
  is_bot: z.boolean(),
  first_name: z.string(),
  last_name: z.string().optional(),
  username: z.string().optional(),
  language_code: z.string().optional(),
})
export type TelegramApiUser = z.infer<typeof telegramApiUserSchema>

const photoSizeSchema = z.looseObject({
  file_id: z.string(),
  file_size: z.number().optional(),
  width: z.number(),
  height: z.number(),
})

const documentSchema = z.looseObject({
  file_id: z.string(),
  file_name: z.string().optional(),
  mime_type: z.string().optional(),
  file_size: z.number().optional(),
})

export const telegramMessageSchema = z.looseObject({
  message_id: z.number().int(),
  date: z.number(),
  chat: chatSchema,
  from: telegramApiUserSchema,
  message_thread_id: z.number().int().optional(),
  is_topic_message: z.boolean().optional(),
  text: z.string().optional(),
  caption: z.string().optional(),
  // Shared by every photo/document of one album. Telegram delivers an album as
  // one update per item, so this is the only way to tell "five files, one
  // thought" from five separate messages.
  media_group_id: z.string().optional().catch(undefined),
  photo: z.array(photoSizeSchema).optional().catch(undefined),
  document: documentSchema.optional().catch(undefined),
  forum_topic_created: z.looseObject({ name: z.string().optional() }).optional().catch(undefined),
})
export type TelegramMessage = z.infer<typeof telegramMessageSchema>

export const telegramCallbackQuerySchema = z.looseObject({
  id: z.string(),
  from: telegramApiUserSchema,
  data: z.string().optional(),
  // May be an InaccessibleMessage (date 0) when the original is gone; the three
  // fields read here are present on that too, but a shape without them is
  // dropped rather than failing the query.
  message: z
    .looseObject({
      message_id: z.number().int(),
      chat: chatRefSchema,
      message_thread_id: z.number().int().optional(),
    })
    .optional()
    .catch(undefined),
})
export type TelegramCallbackQuery = z.infer<typeof telegramCallbackQuerySchema>

/** The user pressed "stop" on a draft the bot was streaming (sendMessageDraft's `can_stop`).
 * The bot sends none now; the update is still read, so a draft an older run left can be stopped. */
export const messageGenerationStoppedSchema = z.looseObject({
  chat: chatRefSchema,
  message_thread_id: z.number().int().optional(),
  draft_id: z.number().int(),
})
export type MessageGenerationStopped = z.infer<typeof messageGenerationStoppedSchema>

export const updateSchema = z.looseObject({
  update_id: z.number().int(),
  message: telegramMessageSchema.optional(),
  callback_query: telegramCallbackQuerySchema.optional(),
  stopped_message_generation: messageGenerationStoppedSchema.optional(),
})
export type Update = z.infer<typeof updateSchema>

/**
 * What getUpdates hands back before any of the above is applied: just the id.
 * It is split out so a poller can always advance its offset past an update it
 * could not parse. Dropping an unparseable update without moving the offset
 * would fetch the same one forever.
 */
export const rawUpdateSchema = z.looseObject({ update_id: z.number().int() })
export type RawUpdate = z.infer<typeof rawUpdateSchema>

/** `raw` as an Update, or null if it does not have the shape the bot needs. Never throws. */
export function parseUpdate(raw: unknown): Update | null {
  const parsed = updateSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

// --- request parameter types -----------------------------------------------------

export type ChatId = number | string

export type ParseMode = 'HTML' | 'MarkdownV2' | 'Markdown'

export interface InlineKeyboardButton {
  text: string
  callback_data?: string
  url?: string
  web_app?: { url: string }
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][]
}

export interface LinkPreviewOptions {
  is_disabled?: boolean
  url?: string
  prefer_small_media?: boolean
  prefer_large_media?: boolean
  show_above_text?: boolean
}

export interface BotCommand {
  command: string
  description: string
}

export type MenuButton =
  | { type: 'default' }
  | { type: 'commands' }
  | { type: 'web_app'; text: string; web_app: { url: string } }

export type ChatAction =
  | 'typing'
  | 'upload_photo'
  | 'record_video'
  | 'upload_video'
  | 'record_voice'
  | 'upload_voice'
  | 'upload_document'
  | 'choose_sticker'
  | 'find_location'
  | 'record_video_note'
  | 'upload_video_note'

/**
 * Parameters of setMySettings (Bot API 10.5). Passed through as given: the
 * three topic switches are the ones this integration sets, and the index
 * signature leaves room for the rest of the method's parameters without this
 * type needing an edit for each.
 */
export interface MySettings {
  has_topics_enabled?: boolean
  allows_users_to_create_topics?: boolean
  has_topic_sidebar?: boolean
  [key: string]: unknown
}

// --- the client ------------------------------------------------------------------

/**
 * What this client needs of `fetch`. Narrower than `typeof fetch`, which under
 * Bun also carries `preconnect`: a test's fake would otherwise need a cast to
 * be passed in, and the real `fetch` is assignable to this as it is.
 */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface TelegramClientOptions {
  /** Defaults to the global `fetch`, looked up at call time so a test that
   * replaces `globalThis.fetch` after construction is still honoured. */
  fetch?: FetchLike
  /** Defaults to https://api.telegram.org. */
  baseUrl?: string
  /** Time limit for an ordinary call. Long-poll and file transfers have their
   * own, derived from their parameters. Defaults to 30s. */
  timeoutMs?: number
}

interface CallOptions {
  signal?: AbortSignal
  timeoutMs: number
}

export function createTelegramClient(token: string, opts: TelegramClientOptions = {}) {
  if (!hasBotTokenCharset(token)) {
    // Not echoing the token: whatever it holds, it is not to be printed.
    throw new Error('Telegram bot token has characters that cannot appear in a Bot API URL')
  }
  const baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const fileTimeoutMs = Math.max(timeoutMs, FILE_TIMEOUT_MS)

  /**
   * One HTTP exchange: `fetch`, then `read` on the Response, all under a single
   * time limit that is also tied to the caller's `signal`. Both steps sit in
   * one try because a dropped connection or an abort mid-body is the same
   * failure as one before the first byte, and every such failure leaves here as
   * a TelegramNetworkError.
   *
   * The work is raced against the signal rather than trusting `fetch` to honour
   * it: the real one does, but a substitute handed in through `opts.fetch` may
   * not, and a call that cannot time out would hang whoever awaits it, the
   * settings request that is checking a token included.
   */
  async function exchange<T>(
    method: string,
    url: string,
    init: RequestInit,
    call: CallOptions,
    read: (response: Response) => Promise<T>,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(call.timeoutMs)
    const signal = call.signal ? AbortSignal.any([call.signal, timeout]) : timeout
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason)
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    // Settled or not, this promise is never awaited on its own: without a
    // handler, an abort after the exchange finished would be reported as an
    // unhandled rejection.
    aborted.catch(() => {})
    try {
      const inFlight = (async () => read(await doFetch(url, { ...init, signal })))()
      return await Promise.race([inFlight, aborted])
    } catch (error) {
      throw networkError(method, error, call.signal, timeout)
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  /** The Bot API call proper: POST, parse the envelope, throw on `ok: false`. */
  async function request(
    method: string,
    body: string | FormData,
    headers: Record<string, string> | undefined,
    call: CallOptions,
  ): Promise<unknown> {
    const { status, text } = await exchange(
      method,
      `${baseUrl}/bot${token}/${method}`,
      { method: 'POST', headers, body },
      call,
      async (response) => ({ status: response.status, text: await response.text() }),
    )

    let json: unknown
    try {
      json = JSON.parse(text)
    } catch {
      throw new TelegramNetworkError(
        method,
        'bad_response',
        `answered HTTP ${status} with a non-JSON body`,
      )
    }
    const envelope = envelopeSchema.safeParse(json)
    if (!envelope.success) {
      throw new TelegramNetworkError(
        method,
        'bad_response',
        `answered HTTP ${status} with an unexpected body`,
      )
    }
    if (!envelope.data.ok) {
      throw new TelegramApiError(
        method,
        envelope.data.error_code ?? status,
        envelope.data.description ?? `HTTP ${status}`,
        envelope.data.parameters,
        token,
      )
    }
    return envelope.data.result
  }

  /** A JSON-bodied method whose result is parsed with `schema`. */
  async function call<S extends z.ZodType>(
    method: string,
    params: object | undefined,
    schema: S,
    options: Partial<CallOptions> = {},
  ): Promise<z.infer<S>> {
    const result = await request(
      method,
      JSON.stringify(params ?? {}),
      { 'Content-Type': 'application/json' },
      { signal: options.signal, timeoutMs: options.timeoutMs ?? timeoutMs },
    )
    return parseResult(method, schema, result)
  }

  return {
    getMe: () => call('getMe', undefined, botInfoSchema),

    /**
     * Long-polls for updates. `timeout` is Telegram's own long-poll window in
     * seconds, and this call's time limit is that plus a margin, so the fetch
     * can never give up before Telegram would have answered. Abort `signal` to
     * cut a poll short (a TelegramNetworkError of kind 'aborted').
     *
     * Returns the updates unparsed apart from their ids; see rawUpdateSchema
     * and parseUpdate.
     */
    getUpdates: (params: {
      offset?: number
      limit?: number
      timeout?: number
      allowed_updates?: string[]
      signal?: AbortSignal
    }): Promise<RawUpdate[]> => {
      const { signal, ...body } = params
      return call('getUpdates', body, z.array(rawUpdateSchema), {
        signal,
        timeoutMs: (body.timeout ?? 0) * 1000 + LONG_POLL_MARGIN_MS,
      })
    },

    setMySettings: async (params: MySettings): Promise<void> => {
      await call('setMySettings', params, z.unknown())
    },

    setMyCommands: async (params: {
      commands: BotCommand[]
      language_code?: string
      scope?: { type: string; chat_id?: ChatId }
    }): Promise<void> => {
      await call('setMyCommands', params, z.unknown())
    },

    setChatMenuButton: async (params: {
      chat_id?: number
      menu_button: MenuButton
    }): Promise<void> => {
      await call('setChatMenuButton', params, z.unknown())
    },

    sendMessage: (params: {
      chat_id: ChatId
      message_thread_id?: number
      text: string
      parse_mode?: ParseMode
      reply_markup?: InlineKeyboardMarkup
      link_preview_options?: LinkPreviewOptions
      /** Delivers without a sound or a notification. */
      disable_notification?: boolean
    }): Promise<SentMessage> => call('sendMessage', params, sentMessageSchema),

    // Not called by the bot any more: a running turn is shown as an edited
    // status message instead (outbound.ts). Kept because it is a method of the
    // Bot API this client mirrors.
    sendMessageDraft: async (params: {
      chat_id: number
      message_thread_id?: number
      draft_id: number
      text?: string
      parse_mode?: ParseMode
      can_stop?: boolean
      keep_on_stop?: boolean
    }): Promise<void> => {
      await call('sendMessageDraft', params, z.unknown())
    },

    editMessageText: async (params: {
      chat_id: ChatId
      message_id: number
      text: string
      parse_mode?: ParseMode
      reply_markup?: InlineKeyboardMarkup
      link_preview_options?: LinkPreviewOptions
    }): Promise<void> => {
      await call('editMessageText', params, z.unknown())
    },

    editMessageReplyMarkup: async (params: {
      chat_id: ChatId
      message_id: number
      reply_markup?: InlineKeyboardMarkup
    }): Promise<void> => {
      await call('editMessageReplyMarkup', params, z.unknown())
    },

    deleteMessage: async (params: { chat_id: ChatId; message_id: number }): Promise<void> => {
      await call('deleteMessage', params, z.unknown())
    },

    /**
     * Uploads `document.content` as a file named `document.filename`.
     * Multipart, because Telegram has no JSON form of an upload. Every other
     * field travels as a string form field.
     */
    sendDocument: (params: {
      chat_id: ChatId
      message_thread_id?: number
      document: { filename: string; content: string | Uint8Array }
      caption?: string
      parse_mode?: ParseMode
    }): Promise<SentMessage> => {
      const form = new FormData()
      form.set('chat_id', String(params.chat_id))
      if (params.message_thread_id !== undefined) {
        form.set('message_thread_id', String(params.message_thread_id))
      }
      if (params.caption !== undefined) form.set('caption', params.caption)
      if (params.parse_mode !== undefined) form.set('parse_mode', params.parse_mode)
      const { content, filename } = params.document
      form.set('document', new Blob([content]), filename)
      // No Content-Type header: fetch has to set it, because it carries the
      // multipart boundary.
      return request('sendDocument', form, undefined, { timeoutMs: fileTimeoutMs }).then((result) =>
        parseResult('sendDocument', sentMessageSchema, result),
      )
    },

    createForumTopic: (params: {
      chat_id: ChatId
      name: string
      icon_color?: number
    }): Promise<ForumTopic> => call('createForumTopic', params, forumTopicSchema),

    editForumTopic: async (params: {
      chat_id: ChatId
      message_thread_id: number
      name: string
    }): Promise<void> => {
      await call('editForumTopic', params, z.unknown())
    },

    deleteForumTopic: async (params: {
      chat_id: ChatId
      message_thread_id: number
    }): Promise<void> => {
      await call('deleteForumTopic', params, z.unknown())
    },

    answerCallbackQuery: async (params: {
      callback_query_id: string
      text?: string
      show_alert?: boolean
    }): Promise<void> => {
      await call('answerCallbackQuery', params, z.unknown())
    },

    sendChatAction: async (params: {
      chat_id: ChatId
      message_thread_id?: number
      action: ChatAction
    }): Promise<void> => {
      await call('sendChatAction', params, z.unknown())
    },

    getFile: (params: { file_id: string }): Promise<FileInfo> =>
      call('getFile', params, fileInfoSchema),

    /**
     * Streams a file previously resolved with getFile. `filePath` is Telegram's
     * own `file_path`, and is checked before it is put in a URL that has the
     * token in it: a path that could climb out of the file area, or smuggle in
     * a query, is refused rather than sent.
     *
     * The returned Response's body is still unread, and this call's time limit
     * keeps running until it is consumed, so read it promptly.
     */
    downloadFile: async (
      filePath: string,
      options: { signal?: AbortSignal } = {},
    ): Promise<Response> => {
      const segments = filePath.split('/')
      if (segments.some((s) => s === '' || s === '.' || s === '..' || /[?#\\]/.test(s))) {
        throw new Error('Refusing to download: file_path is not a plain relative path')
      }
      const url = `${baseUrl}/file/bot${token}/${segments.map(encodeURIComponent).join('/')}`
      const response = await exchange(
        'downloadFile',
        url,
        { method: 'GET' },
        { signal: options.signal, timeoutMs: fileTimeoutMs },
        async (r) => r,
      )
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new TelegramApiError(
          'downloadFile',
          response.status,
          `file download answered HTTP ${response.status}`,
          undefined,
          token,
        )
      }
      return response
    },
  }
}

export type TelegramClient = ReturnType<typeof createTelegramClient>

// --- helpers ---------------------------------------------------------------------

/**
 * A failed fetch as a TelegramNetworkError. Which kind is read off the signals
 * rather than the error, whose name differs between runtimes: the caller's
 * signal firing is an abort, this client's own timer firing is a timeout, and
 * anything else never got a response.
 *
 * Only the error's name and code are kept. Its message can contain the URL.
 */
function networkError(
  method: string,
  error: unknown,
  callerSignal: AbortSignal | undefined,
  timeout: AbortSignal,
): TelegramNetworkError {
  if (callerSignal?.aborted) return new TelegramNetworkError(method, 'aborted', 'was aborted')
  if (timeout.aborted) return new TelegramNetworkError(method, 'timeout', 'timed out')
  const name = error instanceof Error ? error.name : 'unknown error'
  const code = (error as { code?: unknown } | null)?.code
  const suffix = typeof code === 'string' && /^[\w.-]{1,40}$/.test(code) ? ` (${code})` : ''
  return new TelegramNetworkError(method, 'network', `request failed: ${name}${suffix}`)
}

/** `result` parsed with `schema`, or a bad_response error that names the
 * offending fields but never echoes values. */
function parseResult<S extends z.ZodType>(method: string, schema: S, result: unknown): z.infer<S> {
  const parsed = schema.safeParse(result)
  if (parsed.success) return parsed.data
  const fields = parsed.error.issues.map((i) => i.path.join('.') || '(root)').join(', ')
  throw new TelegramNetworkError(
    method,
    'bad_response',
    `returned an unexpected result (${fields})`,
  )
}
