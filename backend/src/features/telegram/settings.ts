// The Telegram integration's configuration and the bot's own heartbeat — two
// keys in `system_settings` (see db/schema.ts for the table, and
// features/learning/schedule.ts, whose pattern this follows):
//
//   telegram         written only by the API (the Telegram page): whether the
//                    bot is on, its token, who it is, where the web UI lives,
//                    what the chat's menu button shows, and whether the status
//                    message shows the agent's thoughts. The bot reads it.
//   telegram_poller  written only by the bot process: what the poller is doing.
//                    The API reads it for the status panel.
//
// One writer per key is what keeps this simple: the two processes never
// overwrite each other, so neither needs a lock against the other.
//
// "No row" means the default, and a row that fails its schema is treated as no
// row (a hand-edited or stale value should degrade the feature, not 500 the
// page) — the same stance as features/system/settings.ts. Unlike the other
// keys, the warning for a malformed row names the fields at fault and never
// prints the value: this one holds the bot token.

import { z } from '@hono/zod-openapi'
import { eq } from 'drizzle-orm'
import { db } from '@/db/client'
import { systemSettings } from '@/db/schema'
import { env } from '@/env'
import { badRequest, serviceUnavailable } from '@/lib/errors'
import { logger } from '@/lib/logger'
import {
  createTelegramClient,
  hasBotTokenCharset,
  TelegramApiError,
  TelegramNetworkError,
} from './client'
import {
  type TelegramSettingsDto,
  telegramMenuButtonSchema,
  telegramPollerStateNameSchema,
  type UpdateTelegramSettingsInput,
} from './schema'

export const TELEGRAM_SETTINGS_KEY = 'telegram'
export const TELEGRAM_POLLER_KEY = 'telegram_poller'

/** How long a token check may take before Telegram counts as unreachable. */
const TOKEN_CHECK_TIMEOUT_MS = 10_000

// --- the `telegram` key ------------------------------------------------------

export const telegramSettingsSchema = z.object({
  enabled: z.boolean(),
  botToken: z.string().nullable(),
  botId: z.number().int().nullable(),
  botUsername: z.string().nullable(),
  publicBaseUrl: z.string().nullable(),
  /** Defaulted rather than required: rows stored before this field existed
   * lack it, and a row that fails the schema is read as no row at all, which
   * would drop the operator's bot token. A value that is present but is not
   * one of the two still fails the row, like any other bad field. */
  menuButton: telegramMenuButtonSchema.default('app'),
  /** Whether a running turn's status message shows what the agent was last
   * thinking. Defaulted for the same reason as `menuButton`: a row stored before
   * this field existed must read as true, not fail and take the token with it. */
  showThoughts: z.boolean().default(true),
  /** ISO. Set on every false -> true transition of `enabled`. */
  enabledAt: z.iso.datetime().nullable(),
  /** ISO. Bumped on every write, so the bot can notice a change by comparing
   * one string instead of every field. */
  updatedAt: z.iso.datetime(),
})
export type TelegramSettings = z.infer<typeof telegramSettingsSchema>

export const DEFAULT_TELEGRAM_SETTINGS: TelegramSettings = {
  enabled: false,
  botToken: null,
  botId: null,
  botUsername: null,
  publicBaseUrl: null,
  menuButton: 'app',
  showThoughts: true,
  enabledAt: null,
  updatedAt: new Date(0).toISOString(),
}

/** What a write may change. `updatedAt` is not on offer: it is always bumped. */
export type TelegramSettingsPatch = Partial<Omit<TelegramSettings, 'updatedAt'>>

// --- the `telegram_poller` key -----------------------------------------------

/** How far the scan for new sessions has got: the `(created_at, id)` of the last
 * session it finished with, at the millisecond a JS Date has. */
export const sessionWatermarkSchema = z.object({
  createdAt: z.iso.datetime(),
  id: z.uuid(),
})
export type SessionWatermark = z.infer<typeof sessionWatermarkSchema>

/** The same for the scan of finished compactions, by `(finished_at, id)`. */
export const compactionWatermarkSchema = z.object({
  finishedAt: z.iso.datetime(),
  id: z.uuid(),
})
export type CompactionWatermark = z.infer<typeof compactionWatermarkSchema>

export const pollerStateSchema = z.object({
  botId: z.number().int().nullable(),
  /** The last update id the poller finished handling; its resume point. */
  lastUpdateId: z.number().int().nullable(),
  state: telegramPollerStateNameSchema,
  detail: z.string().nullable(),
  heartbeatAt: z.iso.datetime().nullable(),
  /** The allowlist as the bot last saw it, so it can diff against the current
   * one and tell users they were added or removed. Null before the first look,
   * which is how it tells "first run" from "everyone was removed". */
  allowlistSnapshot: z.array(z.number().int()).nullable(),
  /** Where the scan for newly created sessions (auto-link) stopped. Null before
   * its first look, which starts it at "now": there is no backfill. Defaulted,
   * and `catch`ed, rather than required: a row stored before this field existed
   * lacks it, and a row that fails the schema is read as no row at all, which
   * would drop `lastUpdateId` (the bot would replay Telegram's backlog) and the
   * allowlist snapshot. A value that has gone bad reads as null instead of
   * failing the row: the worst that costs is starting the scan again from now. */
  sessionWatermark: sessionWatermarkSchema.nullable().default(null).catch(null),
  /** Where the scan for finished compactions stopped; same rules as above. */
  compactionWatermark: compactionWatermarkSchema.nullable().default(null).catch(null),
})
export type PollerState = z.infer<typeof pollerStateSchema>

export const DEFAULT_POLLER_STATE: PollerState = {
  botId: null,
  lastUpdateId: null,
  state: 'idle',
  detail: null,
  heartbeatAt: null,
  allowlistSnapshot: null,
  sessionWatermark: null,
  compactionWatermark: null,
}

// --- reading and writing a key -----------------------------------------------

/** The stored value for `key`, or null if there is no row or it is malformed. */
async function readKey<T>(key: string, schema: z.ZodType<T>): Promise<T | null> {
  const [row] = await db
    .select({ value: systemSettings.value })
    .from(systemSettings)
    .where(eq(systemSettings.key, key))
    .limit(1)
  if (!row) return null

  const parsed = schema.safeParse(row.value)
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.join('.') || '(root)').join(', ')
    logger.warn(
      `Stored ${key} does not match the expected shape (${fields}) — treating it as unset`,
    )
    return null
  }
  return parsed.data
}

/**
 * Read-modify-write of one key, atomic against another writer of the same key.
 *
 * The row is created from the default first if it is missing, because
 * `FOR UPDATE` can only lock a row that exists, and then locked for the rest
 * of the transaction. All of it runs on the one connection the transaction
 * holds, so nothing here waits on a second slot of the pool while holding the
 * first.
 *
 * A stored value that fails its schema is replaced by the default before
 * `change` sees it, so a malformed row heals on the next write instead of
 * being merged into forever.
 */
async function modifyKey<T>(
  key: string,
  schema: z.ZodType<T>,
  fallback: T,
  change: (current: T) => T,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx
      .insert(systemSettings)
      .values({ key, value: fallback, updatedAt: new Date() })
      .onConflictDoNothing()
    const [row] = await tx
      .select({ value: systemSettings.value })
      .from(systemSettings)
      .where(eq(systemSettings.key, key))
      .for('update')
    const parsed = schema.safeParse(row?.value)
    const current = parsed.success ? parsed.data : fallback
    // Parsed on the way out as well as in: a patch that would store a value
    // the reader then rejects is a bug to find here, not on the next read.
    const next = schema.parse(change(current))
    await tx
      .update(systemSettings)
      .set({ value: next, updatedAt: new Date() })
      .where(eq(systemSettings.key, key))
    return next
  })
}

/** `current` with `patch` laid over it. A key set to `undefined` is left alone,
 * which is what a caller building a patch from optional inputs means by it. */
function merge<T extends object>(current: T, patch: Partial<T>): T {
  const defined = Object.entries(patch).filter(([, value]) => value !== undefined)
  return { ...current, ...Object.fromEntries(defined) }
}

/**
 * An ISO time strictly after `previous`, and not before now. Two writes in the
 * same millisecond would otherwise carry the same `updatedAt`, and the bot's
 * "did it change" comparison would miss the second.
 */
function nextUpdatedAt(previous: string): string {
  return new Date(Math.max(Date.now(), Date.parse(previous) + 1)).toISOString()
}

// --- the exported helpers ----------------------------------------------------

/** The stored settings, or the defaults (disabled, no token) when there are none. */
export async function readTelegramSettings(): Promise<TelegramSettings> {
  return (await readKey(TELEGRAM_SETTINGS_KEY, telegramSettingsSchema)) ?? DEFAULT_TELEGRAM_SETTINGS
}

/** Merges `patch` into the stored settings and bumps `updatedAt`. Returns what is now stored. */
export function writeTelegramSettings(patch: TelegramSettingsPatch): Promise<TelegramSettings> {
  return modifyTelegramSettings(() => patch)
}

/** Like writeTelegramSettings, but the patch is chosen from the value the write
 * is about to replace, under the row lock. A caller deciding from an earlier
 * read could act on settings another request has since changed. */
function modifyTelegramSettings(
  change: (current: TelegramSettings) => TelegramSettingsPatch,
): Promise<TelegramSettings> {
  return modifyKey(
    TELEGRAM_SETTINGS_KEY,
    telegramSettingsSchema,
    DEFAULT_TELEGRAM_SETTINGS,
    (current) => ({
      ...merge(current, change(current)),
      updatedAt: nextUpdatedAt(current.updatedAt),
    }),
  )
}

/** What the poller last reported, or null if it never has (or the row is malformed). */
export function readPollerState(): Promise<PollerState | null> {
  return readKey(TELEGRAM_POLLER_KEY, pollerStateSchema)
}

/** Merges `patch` into the poller's state. Written by the bot process only. */
export function writePollerState(patch: Partial<PollerState>): Promise<PollerState> {
  return modifyKey(TELEGRAM_POLLER_KEY, pollerStateSchema, DEFAULT_POLLER_STATE, (current) =>
    merge(current, patch),
  )
}

// --- the API's view of both --------------------------------------------------

/** What GET /telegram/settings returns. Built field by field so a column added
 * to the stored value, the token above all, is not served by accident. */
export async function getTelegramSettingsDto(): Promise<TelegramSettingsDto> {
  const [settings, poller] = await Promise.all([readTelegramSettings(), readPollerState()])
  return {
    enabled: settings.enabled,
    configured: settings.botToken !== null,
    botId: settings.botId,
    botUsername: settings.botUsername,
    publicBaseUrl: settings.publicBaseUrl,
    menuButton: settings.menuButton,
    showThoughts: settings.showThoughts,
    poller: poller && {
      state: poller.state,
      detail: poller.detail,
      heartbeatAt: poller.heartbeatAt,
      botId: poller.botId,
    },
  }
}

/**
 * `raw` as a normalised public base URL, or null if it is not an acceptable one.
 *
 * Acceptable is an absolute https URL naming a host. A trailing slash is
 * dropped, because the bot appends paths to this. Credentials, a query and a
 * fragment are refused rather than stripped: a base URL carrying them is a
 * mistake, and this value ends up in a button on the user's phone.
 */
export function parsePublicBaseUrl(raw: string): string | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || !url.hostname) return null
  if (url.username || url.password || url.search || url.hash) return null
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
}

/** Asks Telegram who `token` belongs to. */
async function verifyToken(token: string): Promise<{ botId: number; botUsername: string | null }> {
  // A token with characters that cannot be in one is not worth sending, and
  // would not survive being put in a URL path.
  if (!hasBotTokenCharset(token)) throw badRequest('invalid_token')
  try {
    // The same base URL the bot process dials (blank in production), so a dev
    // box pointed at a fake Telegram checks tokens against the fake too.
    const me = await createTelegramClient(token, {
      timeoutMs: TOKEN_CHECK_TIMEOUT_MS,
      baseUrl: env.TELEGRAM_API_BASE_URL,
    }).getMe()
    return { botId: me.id, botUsername: me.username ?? null }
  } catch (error) {
    if (error instanceof TelegramApiError && error.isInvalidToken) throw badRequest('invalid_token')
    // Anything else says nothing about the token: Telegram unreachable, slow,
    // rate-limiting or answering nonsense. Not a reason to reject it. The
    // message is safe to log (see client.ts); an error of another kind is a bug
    // here and is left to surface as one.
    if (error instanceof TelegramApiError || error instanceof TelegramNetworkError) {
      logger.warn(`Could not check the Telegram bot token: ${error.message}`)
      throw serviceUnavailable('telegram_unreachable')
    }
    throw error
  }
}

/**
 * PUT /telegram/settings. Throws an AppError whose message is the machine code
 * the route documents: invalid_public_url, invalid_token, telegram_unreachable,
 * token_required.
 *
 * Everything that can be refused without a network call is refused first, and
 * the token check (a call that can take ten seconds) happens before any write,
 * so a rejected request stores nothing. The write itself is decided under the
 * row lock, because `enabledAt` depends on what `enabled` was a moment ago.
 */
export async function updateTelegramSettings(
  input: UpdateTelegramSettingsInput,
): Promise<TelegramSettingsDto> {
  let publicBaseUrl: string | null = null
  if (input.publicBaseUrl !== null) {
    publicBaseUrl = parsePublicBaseUrl(input.publicBaseUrl)
    if (publicBaseUrl === null) throw badRequest('invalid_public_url')
  }

  const clearing = input.botToken === null
  const newToken = typeof input.botToken === 'string' ? input.botToken : undefined
  const verified = newToken === undefined ? undefined : await verifyToken(newToken)

  await modifyTelegramSettings((current) => {
    // Clearing the token turns the bot off with it, whatever `enabled` says:
    // an enabled bot with no token is not a state this integration has.
    const enabled = clearing ? false : input.enabled
    const botToken = clearing ? null : (newToken ?? current.botToken)
    if (enabled && botToken === null) throw badRequest('token_required')

    return {
      enabled,
      publicBaseUrl,
      // Undefined when the caller did not send it, which `merge` leaves alone:
      // the enable switch and the token form must not reset the choice.
      menuButton: input.menuButton,
      showThoughts: input.showThoughts,
      botToken,
      botId: clearing ? null : (verified?.botId ?? current.botId),
      botUsername: clearing ? null : verified ? verified.botUsername : current.botUsername,
      enabledAt: enabled && !current.enabled ? new Date().toISOString() : current.enabledAt,
    }
  })
  return getTelegramSettingsDto()
}
