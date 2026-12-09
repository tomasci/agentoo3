// `@hono/zod-openapi`'s own `z`, not bare 'zod', for the reason
// features/system/schema.ts opens with: importing it is what adds `.openapi()`
// to every schema, and the bot process imports this module with no
// OpenAPIHono anywhere in its import graph.
import { z } from '@hono/zod-openapi'
import { requestedModeSchema } from '@/features/sessions/schema'

// --- settings ----------------------------------------------------------------

/** What the poller last reported. `conflict` means another getUpdates client
 * is polling the same bot, so this one backed off. */
export const telegramPollerStateNameSchema = z.enum(['idle', 'running', 'conflict', 'error'])

export const telegramPollerStatusSchema = z.object({
  state: telegramPollerStateNameSchema,
  detail: z
    .string()
    .nullable()
    .openapi({ description: 'Why, when the state is not a healthy one' }),
  heartbeatAt: z.iso
    .datetime()
    .nullable()
    .openapi({
      description:
        'When the bot last said it was alive. A state of `running` with an old heartbeat is a ' +
        'bot that died without saying so; how old counts as old is the caller’s call.',
    }),
  botId: z.number().int().nullable().openapi({
    description: 'The bot the poller is actually polling, which can lag a token change',
  }),
})

/** What the bottom-left button of the bot's chat shows. Telegram has one such
 * button and it is either the command menu or a Mini App launcher, never both,
 * which is why the choice is stored rather than derived. */
export const telegramMenuButtonSchema = z.enum(['app', 'commands'])
export type TelegramMenuButton = z.infer<typeof telegramMenuButtonSchema>

const menuButtonDescription =
  '`app` opens agentoo as a Mini App (needs `publicBaseUrl`; without one Telegram’s default ' +
  'button is used). `commands` shows the bot’s command menu, and `/app` then opens agentoo.'

const showThoughtsDescription =
  'Whether a running turn’s status message in Telegram shows what the agent was last thinking ' +
  '(the 💭 line, taken from its readable reasoning or its remarks between steps). Off leaves ' +
  'that line out and changes nothing else.'

export const telegramSettingsResponseSchema = z.object({
  enabled: z.boolean(),
  configured: z
    .boolean()
    .openapi({ description: 'Whether a bot token is stored. The token itself is never returned.' }),
  botId: z.number().int().nullable(),
  botUsername: z.string().nullable(),
  publicBaseUrl: z.string().nullable().openapi({
    description: 'Where the web UI is reachable from the phone, without a trailing slash',
    example: 'https://agentoo.example.org',
  }),
  menuButton: telegramMenuButtonSchema.openapi({
    description: `What the bot chat’s menu button shows. ${menuButtonDescription}`,
  }),
  showThoughts: z.boolean().openapi({ description: showThoughtsDescription }),
  poller: telegramPollerStatusSchema.nullable().openapi({
    description: 'Null until the bot process has reported once',
  }),
})
export type TelegramSettingsDto = z.infer<typeof telegramSettingsResponseSchema>

export const updateTelegramSettingsSchema = z.object({
  enabled: z.boolean(),
  publicBaseUrl: z.string().trim().max(2048).nullable().openapi({
    description: 'An absolute https URL, or null for none',
  }),
  botToken: z
    .string()
    .trim()
    .max(256)
    .nullable()
    .optional()
    .openapi({
      description:
        'Absent keeps the stored token. A string is checked with Telegram (getMe) and stored. ' +
        'Null clears the token, the bot identity, and forces `enabled` off.',
    }),
  menuButton: telegramMenuButtonSchema.optional().openapi({
    description: `Absent keeps the stored choice. ${menuButtonDescription}`,
  }),
  showThoughts: z
    .boolean()
    .optional()
    .openapi({
      description: `Absent keeps the stored choice. ${showThoughtsDescription}`,
    }),
})
export type UpdateTelegramSettingsInput = z.infer<typeof updateTelegramSettingsSchema>

// --- allowlist ---------------------------------------------------------------

const autoLinkDescription =
  'Auto-link new sessions: the bot opens a topic in this user’s chat for every session created ' +
  'anywhere (the web UI, Telegram, an idea handoff, a compaction) after this was switched on. ' +
  'Sessions that already existed are never linked, and switching it off keeps the topics it ' +
  'made. A topic appears about 15 to 20 seconds after the session is created. Off by default.'

const autoLinkAutomationsDescription =
  'Include sessions started by automations. Only matters while `autoLink` is on, and off by ' +
  'default: a busy schedule would otherwise open a topic per firing.'

export const telegramUserSchema = z.object({
  telegramUserId: z.number().int().openapi({
    description:
      'Telegram’s numeric user id, which is also the id of their private chat with the bot',
  }),
  label: z.string().nullable().openapi({ description: 'The operator’s own note' }),
  displayName: z.string().nullable().openapi({
    description: 'Taken from Telegram by the bot the first time the user writes to it',
  }),
  defaultMode: requestedModeSchema,
  unreachableAt: z.iso.datetime().nullable().openapi({
    description:
      'When Telegram refused delivery because the user blocked the bot; cleared on their next message',
  }),
  autoLink: z.boolean().openapi({ description: autoLinkDescription }),
  autoLinkAutomations: z.boolean().openapi({ description: autoLinkAutomationsDescription }),
  createdAt: z.iso.datetime(),
})
export type TelegramUserDto = z.infer<typeof telegramUserSchema>

const labelSchema = z.string().trim().max(100).nullable().openapi({
  description: 'Free text. Blank is stored as no label.',
})

export const createTelegramUserSchema = z.object({
  telegramUserId: z.number().int().positive().safe(),
  label: labelSchema.optional(),
})
export type CreateTelegramUserInput = z.infer<typeof createTelegramUserSchema>

export const updateTelegramUserSchema = z.object({
  label: labelSchema.optional(),
  defaultMode: requestedModeSchema.optional(),
  autoLink: z
    .boolean()
    .optional()
    .openapi({
      description: `Absent keeps the stored choice. Switching it from off to on starts counting from now. ${autoLinkDescription}`,
    }),
  autoLinkAutomations: z
    .boolean()
    .optional()
    .openapi({ description: `Absent keeps the stored choice. ${autoLinkAutomationsDescription}` }),
})
export type UpdateTelegramUserInput = z.infer<typeof updateTelegramUserSchema>

export const telegramUserIdParamSchema = z.object({
  telegramUserId: z.coerce
    .number()
    .int()
    .positive()
    .safe()
    .openapi({ param: { name: 'telegramUserId', in: 'path' }, example: 123456789 }),
})

// --- the Telegram task picker ----------------------------------------------------

export const telegramAttachedBodySchema = z.object({
  fileIds: z
    .array(z.string().uuid())
    .min(1)
    .max(20)
    .openapi({ description: 'The session files the picker just attached (from their 201s)' }),
})
export type TelegramAttachedBody = z.infer<typeof telegramAttachedBodySchema>
