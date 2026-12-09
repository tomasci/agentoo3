import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi'
import { errorSchema } from '@/features/projects/schema'
import { AppError, conflict, errorBody, notFound } from '@/lib/errors'
import { notifyAttachedFromTelegram } from './attach-notice'
import {
  AlreadyExistsError,
  addUser,
  listAllowedUsers,
  removeUser,
  type TelegramUser,
  updateUser,
} from './bindings'
import {
  createTelegramUserSchema,
  type TelegramUserDto,
  telegramAttachedBodySchema,
  telegramSettingsResponseSchema,
  telegramUserIdParamSchema,
  telegramUserSchema,
  updateTelegramSettingsSchema,
  updateTelegramUserSchema,
} from './schema'
import { getTelegramSettingsDto, updateTelegramSettings } from './settings'

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({
  content: { 'application/json': { schema } },
  description,
})

const toDto = (user: TelegramUser): TelegramUserDto => ({
  telegramUserId: user.telegramUserId,
  label: user.label,
  displayName: user.displayName,
  defaultMode: user.defaultMode,
  unreachableAt: user.unreachableAt?.toISOString() ?? null,
  autoLink: user.autoLink,
  autoLinkAutomations: user.autoLinkAutomations,
  createdAt: user.createdAt.toISOString(),
})

export const telegramRouter = new OpenAPIHono()

// Same reasoning as projectsRouter.onError (features/projects/routes.ts):
// lets this router's own tests, which mount it without the full app, see the
// real status rather than Hono's generic 500 for an uncaught throw.
telegramRouter.onError((error, c) => {
  if (error instanceof AppError) return c.json(errorBody(error), error.status as 400)
  throw error
})

// --- settings ----------------------------------------------------------------

telegramRouter.openapi(
  createRoute({
    method: 'get',
    path: '/telegram/settings',
    tags: ['telegram'],
    summary: 'The Telegram bot’s configuration and what its poller last reported',
    description:
      'Never returns the bot token: `configured` says whether one is stored. `poller` is null ' +
      'until the bot process has reported once.',
    responses: { 200: json(telegramSettingsResponseSchema, 'Settings') },
  }),
  async (c) => c.json(await getTelegramSettingsDto(), 200),
)

telegramRouter.openapi(
  createRoute({
    method: 'put',
    path: '/telegram/settings',
    tags: ['telegram'],
    summary: 'Save the Telegram bot’s configuration',
    description:
      'A new `botToken` is checked with Telegram (getMe) before anything is stored; its bot id ' +
      'and username are stored with it. Absent keeps the stored token; null clears it and turns ' +
      'the bot off. Turning the bot on without a token is refused. `publicBaseUrl` must be an ' +
      'absolute https URL, and is stored without a trailing slash. `menuButton` and ' +
      '`showThoughts` are optional: absent keeps the stored choice. Returns what GET returns.',
    request: { body: json(updateTelegramSettingsSchema, 'New settings') },
    responses: {
      200: json(telegramSettingsResponseSchema, 'Saved settings'),
      400: json(
        errorSchema,
        '`error` is `invalid_token` (Telegram does not know the token), `invalid_public_url`, ' +
          '`token_required` (enabled with no token), or `Validation failed` for a malformed body',
      ),
      503: json(
        errorSchema,
        '`error` is `telegram_unreachable`: Telegram did not answer in time, so the token could not be checked. Nothing was stored.',
      ),
    },
  }),
  async (c) => c.json(await updateTelegramSettings(c.req.valid('json')), 200),
)

// --- allowlist ---------------------------------------------------------------

telegramRouter.openapi(
  createRoute({
    method: 'get',
    path: '/telegram/users',
    tags: ['telegram'],
    summary: 'The Telegram users allowed to use the bot',
    responses: { 200: json(telegramUserSchema.array(), 'Allowed users, oldest first') },
  }),
  async (c) => c.json((await listAllowedUsers()).map(toDto), 200),
)

telegramRouter.openapi(
  createRoute({
    method: 'post',
    path: '/telegram/users',
    tags: ['telegram'],
    summary: 'Allow a Telegram user',
    request: { body: json(createTelegramUserSchema, 'The user to allow') },
    responses: {
      201: json(telegramUserSchema, 'Added'),
      400: json(errorSchema, 'Invalid input'),
      409: json(errorSchema, '`error` is `already_exists`: that id is already allowed'),
    },
  }),
  async (c) => {
    try {
      return c.json(toDto(await addUser(c.req.valid('json'))), 201)
    } catch (error) {
      if (error instanceof AlreadyExistsError) throw conflict('already_exists')
      throw error
    }
  },
)

telegramRouter.openapi(
  createRoute({
    method: 'patch',
    path: '/telegram/users/{telegramUserId}',
    tags: ['telegram'],
    summary: 'Edit an allowed Telegram user',
    description:
      'Only the fields present are changed; `label: null` clears the label. `autoLink` and ' +
      '`autoLinkAutomations` are optional booleans (anything else is a 400): switching `autoLink` ' +
      'from off to on makes the bot link only sessions created from that moment, sending it ' +
      'while it is already on changes nothing, and switching it off stops future links but ' +
      'keeps the topics already made.',
    request: {
      params: telegramUserIdParamSchema,
      body: json(updateTelegramUserSchema, 'Fields to change'),
    },
    responses: {
      200: json(telegramUserSchema, 'Updated'),
      400: json(errorSchema, 'Invalid input'),
      404: json(errorSchema, 'No such allowed user'),
    },
  }),
  async (c) => {
    const { telegramUserId } = c.req.valid('param')
    const user = await updateUser(telegramUserId, c.req.valid('json'))
    if (!user) throw notFound('Telegram user')
    return c.json(toDto(user), 200)
  },
)

telegramRouter.openapi(
  createRoute({
    method: 'delete',
    path: '/telegram/users/{telegramUserId}',
    tags: ['telegram'],
    summary: 'Stop allowing a Telegram user',
    description:
      'Also forgets their topic bindings. The sessions behind those topics are untouched.',
    request: { params: telegramUserIdParamSchema },
    responses: {
      204: { description: 'Removed' },
      400: json(errorSchema, 'Invalid id'),
      404: json(errorSchema, 'No such allowed user'),
    },
  }),
  async (c) => {
    const { telegramUserId } = c.req.valid('param')
    if (!(await removeUser(telegramUserId))) throw notFound('Telegram user')
    return c.body(null, 204)
  },
)

// --- the Telegram task picker ----------------------------------------------------

telegramRouter.openapi(
  createRoute({
    method: 'post',
    path: '/telegram/sessions/{id}/attached',
    operationId: 'notifyTelegramAttached',
    tags: ['telegram'],
    summary: 'Tell the bot that files were attached from its task picker',
    description:
      'Called by the Jira task picker page when it runs inside Telegram, once its attaches are ' +
      'done. The bot posts a confirmation in every topic linked to the session, listing the ' +
      'files that are still waiting, with a button to send them on their own. Ids that are not ' +
      "this session's files are ignored. 204 whether or not any topic is linked: there is " +
      'nothing for the page to do differently either way.',
    request: {
      params: z.object({
        id: z
          .string()
          .uuid()
          .openapi({ param: { name: 'id', in: 'path' } }),
      }),
      body: json(telegramAttachedBodySchema, 'The attached files'),
    },
    responses: {
      204: { description: 'Passed on to the bot' },
      400: json(errorSchema, 'Invalid input'),
      404: json(errorSchema, 'No such session'),
    },
  }),
  async (c) => {
    await notifyAttachedFromTelegram(c.req.valid('param').id, c.req.valid('json').fileIds)
    return c.body(null, 204)
  },
)
