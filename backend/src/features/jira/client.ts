// A small typed client for the Jira Cloud REST API (v3), over raw `fetch`. It
// reads issues for the task picker, and makes the handful of changes the agent
// is allowed to make (create, edit, assign, move, comment — see actions.ts for
// the rules around them; this file only speaks HTTP).
//
// Shaped after features/telegram/client.ts and for the same reasons. It imports
// nothing from the app (no db, no env, no logger), so a caller that wants a log
// line writes one from the error it catches, and the errors are built so that
// doing so is safe: the API token is a credential that every agent session on
// this machine could otherwise read out of a log, so no message here is ever
// built from a URL, a request, a header, or an underlying fetch error, and
// whatever Jira (or whatever answers at the address someone typed) says is cut
// down and has the token scrubbed out of it first.
//
// Two ways in. A classic API token works on the site itself, with
// `Authorization: Basic base64(email:token)`. A scoped token is refused there
// and works only through Atlassian's gateway, `api.atlassian.com/ex/jira/<cloudId>`,
// with the same header. Which one a connection needs is decided once, when it is
// verified (connections.ts), and passed in here as `useGateway`.

import { z } from 'zod'

const DEFAULT_TIMEOUT_MS = 15_000

const DEFAULT_GATEWAY_ORIGIN = 'https://api.atlassian.com'

/** A `Retry-After` longer than this is surfaced, not waited out: the request
 * that triggered it is a person waiting at a screen. */
const MAX_RETRY_WAIT_SECONDS = 5

/** More than any Jira answer this client asks for. A server that keeps sending is
 * not Jira, and the address was typed by a person. */
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024

/** How many of Jira's own messages an error keeps, and how long each may be. */
const MAX_MESSAGES = 5
const MAX_MESSAGE_CHARS = 300

/**
 * What this client needs of `fetch`. Narrower than `typeof fetch`, which under
 * Bun also carries `preconnect`: a test's fake would otherwise need a cast.
 */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

// --- the site address ------------------------------------------------------------

/**
 * `raw` as the origin of a Jira site, or null if it is not an acceptable one.
 *
 * A bare host (`acme.atlassian.net`) is taken as https; an explicit `http://` is
 * accepted too, for a fake Jira on a developer's machine. Whatever follows the
 * host (path, query, fragment, trailing slash) is dropped: people paste the URL
 * of a board or an issue, and every call here builds its own path. Credentials
 * in the URL are refused rather than dropped: they would never be used, and a
 * token pasted into the wrong box is better told about than quietly ignored.
 */
export function normalizeSiteUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  // `host:8080` parses as a URL with the scheme "host:", so only a string that
  // actually carries `://` is read as having a scheme of its own.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (!url.hostname || url.username || url.password) return null
  return url.origin
}

/** A cloud id is a UUID today. This only has to be safe to put in a URL path. */
const CLOUD_ID = /^[A-Za-z0-9-]{1,64}$/

// --- token hygiene ---------------------------------------------------------------

/**
 * `text` with the token, in every form it travels in, removed. Applied to
 * everything a server says before it can reach a message: a service that echoes
 * the request back at us would otherwise put the Authorization header into an
 * error, and from there into a log line or a response.
 */
function scrub(text: string, secrets: string[]): string {
  let out = text
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('<redacted>')
  }
  return out
}

/** One server-supplied string made fit to put in a message: no control
 * characters, one line, bounded, scrubbed. */
function tidyMessage(text: string, secrets: string[]): string {
  const line = Array.from(scrub(text, secrets))
    .map((ch) => {
      const code = ch.codePointAt(0) ?? 0
      return code < 0x20 || code === 0x7f ? ' ' : ch
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(line)
  return chars.length <= MAX_MESSAGE_CHARS ? line : `${chars.slice(0, MAX_MESSAGE_CHARS).join('')}…`
}

// --- errors ----------------------------------------------------------------------

/**
 * Jira answered, and the answer was "no".
 *
 * The `is*` flags are plain properties so they survive being spread or logged.
 * `messages` is what Jira said, already scrubbed and cut down; it is for the
 * person to read (a JQL syntax error is the one that matters), never for
 * deciding anything.
 */
export class JiraApiError extends Error {
  readonly operation: string
  readonly status: number
  readonly messages: string[]
  /** Jira's per-field complaints (`errors`), field id → message, scrubbed and cut
   * down like `messages`. A refused write names the field it is about here,
   * which is what lets the agent fix the call. */
  readonly fieldErrors: Record<string, string>
  /** Seconds Jira asks us to wait (429), when it said. */
  readonly retryAfter?: number
  /** 401 or 403: the credential was refused, or lacks the scope. */
  readonly isAuth: boolean
  /** 404: no such issue, or none this account may see (Jira says the same for both). */
  readonly isNotFound: boolean
  readonly isRateLimited: boolean

  constructor(
    operation: string,
    status: number,
    messages: string[],
    retryAfter?: number,
    fieldErrors: Record<string, string> = {},
  ) {
    super(
      `Jira ${operation} failed: HTTP ${status}${messages.length ? ` — ${messages.join('; ')}` : ''}`,
    )
    this.name = 'JiraApiError'
    this.operation = operation
    this.status = status
    this.messages = messages
    this.fieldErrors = fieldErrors
    this.retryAfter = retryAfter
    this.isAuth = status === 401 || status === 403
    this.isNotFound = status === 404
    this.isRateLimited = status === 429
  }
}

/**
 * Why no usable answer came back:
 *  - `network`: the request never completed (DNS, refused, reset, TLS).
 *  - `timeout`: it ran past this client's own time limit.
 *  - `aborted`: the caller's `signal` fired.
 *  - `bad_response`: something answered, but not in a shape Jira's API has (an
 *    HTML page from a proxy or from the wrong address, a redirect, a body of
 *    nonsense, a body too large).
 */
export type JiraNetworkErrorKind = 'network' | 'timeout' | 'aborted' | 'bad_response'

export class JiraNetworkError extends Error {
  readonly operation: string
  readonly kind: JiraNetworkErrorKind

  /** `detail` must already be safe to print: callers build it from error names
   * and status codes, never from a fetch error's own message (which can carry
   * the URL). */
  constructor(operation: string, kind: JiraNetworkErrorKind, detail: string) {
    super(`Jira ${operation} ${detail}`)
    this.name = 'JiraNetworkError'
    this.operation = operation
    this.kind = kind
  }
}

// --- what we read ----------------------------------------------------------------
//
// Every shape is loose and every field optional that Jira can leave out, which is
// most of them: null is how Jira says "none" (no assignee, no description, no
// priority on a project that turned them off). A field that is present but of
// the wrong shape is dropped (`catch`) rather than taking the whole issue with it,
// the stance features/telegram/client.ts takes with an optional attachment.

const optionalText = z.string().nullish().catch(undefined)

const nameOf = z.looseObject({ name: optionalText }).nullish().catch(undefined)

const personOf = z
  .looseObject({ displayName: optionalText, emailAddress: optionalText, accountId: optionalText })
  .nullish()
  .catch(undefined)

const issueRefSchema = z.looseObject({
  key: z.string(),
  fields: z
    .looseObject({
      summary: optionalText,
      status: z
        .looseObject({
          name: optionalText,
          statusCategory: z.looseObject({ key: optionalText }).nullish().catch(undefined),
        })
        .nullish()
        .catch(undefined),
    })
    .nullish()
    .catch(undefined),
})

const issueFieldsSchema = z.looseObject({
  summary: optionalText,
  status: z
    .looseObject({
      name: optionalText,
      statusCategory: z.looseObject({ key: optionalText }).nullish().catch(undefined),
    })
    .nullish()
    .catch(undefined),
  issuetype: nameOf,
  priority: nameOf,
  assignee: personOf,
  reporter: personOf,
  labels: z.array(z.string()).nullish().catch(undefined),
  components: z
    .array(z.looseObject({ name: optionalText }))
    .nullish()
    .catch(undefined),
  fixVersions: z
    .array(z.looseObject({ name: optionalText }))
    .nullish()
    .catch(undefined),
  parent: issueRefSchema.nullish().catch(undefined),
  subtasks: z.array(issueRefSchema).nullish().catch(undefined),
  issuelinks: z
    .array(
      z.looseObject({
        type: z
          .looseObject({ name: optionalText, inward: optionalText, outward: optionalText })
          .nullish()
          .catch(undefined),
        inwardIssue: issueRefSchema.nullish().catch(undefined),
        outwardIssue: issueRefSchema.nullish().catch(undefined),
      }),
    )
    .nullish()
    .catch(undefined),
  // ADF (an object) from the v3 API, a plain string from older data.
  description: z.unknown().optional(),
  attachment: z
    .array(
      z.looseObject({
        filename: optionalText,
        mimeType: optionalText,
        size: z.number().nullish().catch(undefined),
      }),
    )
    .nullish()
    .catch(undefined),
  created: optionalText,
  updated: optionalText,
  project: z.looseObject({ key: optionalText, name: optionalText }).nullish().catch(undefined),
})

const idSchema = z.union([z.string(), z.number()]).optional().catch(undefined)

const rawIssueSchema = z.looseObject({
  id: idSchema,
  key: z.string(),
  fields: issueFieldsSchema.nullish().catch(undefined),
})

const searchResponseSchema = z.looseObject({
  issues: z.array(z.unknown()).nullish(),
  nextPageToken: z.string().nullish().catch(undefined),
  isLast: z.boolean().nullish().catch(undefined),
})

const commentsResponseSchema = z.looseObject({
  comments: z.array(z.unknown()).nullish(),
  total: z.number().nullish().catch(undefined),
})

const rawCommentSchema = z.looseObject({
  id: idSchema,
  author: personOf,
  body: z.unknown().optional(),
  created: optionalText,
})

const myselfSchema = z.looseObject({
  accountId: z.string(),
  displayName: optionalText,
  emailAddress: optionalText,
})

const tenantInfoSchema = z.looseObject({ cloudId: z.string() })

const createdIssueSchema = z.looseObject({ id: idSchema, key: z.string() })

const createdCommentSchema = z.looseObject({ id: idSchema })

const rawUserSchema = z.looseObject({
  accountId: z.string(),
  accountType: optionalText,
  displayName: optionalText,
  emailAddress: optionalText,
  active: z.boolean().nullish().catch(undefined),
})

/** An allowed value of a field: an option (`value`), a priority or a component
 * (`name`), a version (`name`), or whatever else carries one of those. */
const allowedValueSchema = z.looseObject({
  id: idSchema,
  name: optionalText,
  value: optionalText,
  key: optionalText,
})

const fieldMetaSchema = z.looseObject({
  fieldId: optionalText,
  key: optionalText,
  name: optionalText,
  required: z.boolean().nullish().catch(undefined),
  hasDefaultValue: z.boolean().nullish().catch(undefined),
  operations: z.array(z.string()).nullish().catch(undefined),
  schema: z
    .looseObject({ type: optionalText, items: optionalText, custom: optionalText })
    .nullish()
    .catch(undefined),
  allowedValues: z.array(z.unknown()).nullish().catch(undefined),
})

const issueTypesPageSchema = z.looseObject({
  issueTypes: z.array(z.unknown()).nullish().catch(undefined),
})

const fieldsPageSchema = z.looseObject({
  fields: z.array(z.unknown()).nullish().catch(undefined),
})

const rawIssueTypeSchema = z.looseObject({
  id: idSchema,
  name: optionalText,
  subtask: z.boolean().nullish().catch(undefined),
  description: optionalText,
})

const transitionsSchema = z.looseObject({
  transitions: z.array(z.unknown()).nullish().catch(undefined),
})

const rawTransitionSchema = z.looseObject({
  id: idSchema,
  name: optionalText,
  hasScreen: z.boolean().nullish().catch(undefined),
  isAvailable: z.boolean().nullish().catch(undefined),
  to: z
    .looseObject({
      name: optionalText,
      statusCategory: z.looseObject({ key: optionalText }).nullish().catch(undefined),
    })
    .nullish()
    .catch(undefined),
  // Keyed by field id, unlike the create metadata's list.
  fields: z.record(z.string(), z.unknown()).nullish().catch(undefined),
})

const permissionsSchema = z.looseObject({
  permissions: z
    .record(z.string(), z.looseObject({ havePermission: z.boolean().nullish().catch(undefined) }))
    .nullish()
    .catch(undefined),
})

// --- what we hand back -----------------------------------------------------------

export type StatusCategory = 'new' | 'indeterminate' | 'done' | 'unknown'

export interface JiraIssueRef {
  key: string
  summary: string | null
  status: string | null
}

export interface JiraIssue {
  id: string
  key: string
  /** The project the issue is in now, which is not always its key's prefix: an
   * issue moved between projects still answers to its old key. */
  projectKey: string | null
  summary: string
  status: string | null
  statusCategory: StatusCategory
  issueType: string | null
  priority: string | null
  assignee: string | null
  assigneeAccountId: string | null
  reporter: string | null
  labels: string[]
  components: string[]
  fixVersions: string[]
  parent: JiraIssueRef | null
  subtasks: JiraIssueRef[]
  /** `relation` is the link type's own wording for this side ("blocks", "is blocked by"). */
  links: (JiraIssueRef & { relation: string })[]
  /** ADF (an object) or a plain string; null when there is none. See adf.ts. */
  description: unknown
  attachments: { filename: string; mimeType: string | null; size: number | null }[]
  created: string | null
  updated: string | null
}

export interface JiraComment {
  id: string | null
  author: string | null
  created: string | null
  /** ADF or a plain string, as with a description. */
  body: unknown
}

export interface JiraCommentPage {
  /** Oldest first, whatever order Jira was asked in. */
  comments: JiraComment[]
  /** Every comment the issue has, of which `comments` is the latest part. */
  total: number
}

export interface JiraSearchPage {
  issues: JiraIssue[]
  /** Pass back to get the next page; null on the last. Jira reports no total. */
  nextPageToken: string | null
}

export interface JiraAccount {
  accountId: string
  displayName: string
  emailAddress: string | null
}

/** An active person, as the assignable-user search returns them. Jira hides
 * the email of most people from most others, so it is often null. */
export interface JiraUser {
  accountId: string
  displayName: string
  emailAddress: string | null
}

export interface JiraIssueTypeMeta {
  id: string
  name: string
  subtask: boolean
  description: string | null
}

/** What a create or a transition screen asks for one field. */
export interface JiraFieldMeta {
  fieldId: string
  name: string
  required: boolean
  hasDefaultValue: boolean
  /** `string`, `array`, `option`, `user`, `priority`, ...; null when Jira did not say. */
  type: string | null
  /** For an array, what it holds. */
  items: string | null
  /** The custom field type's key, for a custom field. */
  custom: string | null
  /** The first values Jira lists (MAX_ALLOWED_VALUES), or null when it lists
   * none: free text, a user, a date. */
  allowedValues: { id: string | null; name: string }[] | null
  /** True when Jira listed more values than are kept. */
  moreValues: boolean
}

export interface JiraTransition {
  id: string
  name: string
  to: { name: string | null; statusCategory: StatusCategory }
  /** Fields the transition's screen shows, the required ones among them. Jira
   * cannot see a workflow validator's demands, so this is a floor, not the
   * whole of what a transition can refuse. */
  fields: JiraFieldMeta[]
}

/** How many allowed values of a field are kept. A select with hundreds of
 * options is a list for a person to search, not one to hand the agent whole. */
export const MAX_ALLOWED_VALUES = 50

const STATUS_CATEGORIES = new Set<StatusCategory>(['new', 'indeterminate', 'done'])

function statusCategoryOf(key: string | null | undefined): StatusCategory {
  return key && STATUS_CATEGORIES.has(key as StatusCategory) ? (key as StatusCategory) : 'unknown'
}

/**
 * A Jira timestamp (`2024-05-01T10:00:00.000+0100`, an offset without a colon,
 * which is not RFC 3339) as an ISO 8601 UTC string, so everything downstream can
 * treat it as a date. Left as it came when it does not parse.
 */
function isoOf(value: string | null | undefined): string | null {
  if (!value) return null
  const time = Date.parse(value)
  return Number.isNaN(time) ? value : new Date(time).toISOString()
}

function refOf(raw: z.infer<typeof issueRefSchema>): JiraIssueRef {
  return {
    key: raw.key,
    summary: raw.fields?.summary ?? null,
    status: raw.fields?.status?.name ?? null,
  }
}

function personName(person: z.infer<typeof personOf>): string | null {
  return person?.displayName ?? person?.emailAddress ?? null
}

function toIssue(raw: z.infer<typeof rawIssueSchema>): JiraIssue {
  const f = raw.fields
  const links: JiraIssue['links'] = []
  for (const link of f?.issuelinks ?? []) {
    // A link is stored once and shown from both ends, worded for the end being
    // looked at: "AB-1 blocks AB-2" here is "is blocked by" from AB-2's side.
    if (link.outwardIssue) {
      links.push({
        ...refOf(link.outwardIssue),
        relation: link.type?.outward ?? link.type?.name ?? 'relates to',
      })
    }
    if (link.inwardIssue) {
      links.push({
        ...refOf(link.inwardIssue),
        relation: link.type?.inward ?? link.type?.name ?? 'relates to',
      })
    }
  }
  return {
    id: raw.id === undefined ? raw.key : String(raw.id),
    key: raw.key,
    projectKey: f?.project?.key ?? null,
    summary: f?.summary ?? '',
    status: f?.status?.name ?? null,
    statusCategory: statusCategoryOf(f?.status?.statusCategory?.key),
    issueType: f?.issuetype?.name ?? null,
    priority: f?.priority?.name ?? null,
    assignee: personName(f?.assignee),
    assigneeAccountId: f?.assignee?.accountId ?? null,
    reporter: personName(f?.reporter),
    labels: f?.labels ?? [],
    components: (f?.components ?? []).map((c) => c.name).filter((n): n is string => !!n),
    fixVersions: (f?.fixVersions ?? []).map((v) => v.name).filter((n): n is string => !!n),
    parent: f?.parent ? refOf(f.parent) : null,
    subtasks: (f?.subtasks ?? []).map(refOf),
    links,
    description: f?.description ?? null,
    attachments: (f?.attachment ?? []).map((a) => ({
      filename: a.filename ?? 'attachment',
      mimeType: a.mimeType ?? null,
      size: a.size ?? null,
    })),
    created: isoOf(f?.created),
    updated: isoOf(f?.updated),
  }
}

function fieldMetaOf(raw: unknown, fallbackId?: string): JiraFieldMeta | null {
  const parsed = fieldMetaSchema.safeParse(raw)
  if (!parsed.success) return null
  const f = parsed.data
  const fieldId = f.fieldId ?? f.key ?? fallbackId
  if (!fieldId) return null
  const values = (f.allowedValues ?? [])
    .map((v) => allowedValueSchema.safeParse(v))
    .filter((v) => v.success)
    .map((v) => ({
      id: v.data.id === undefined ? null : String(v.data.id),
      name: v.data.name ?? v.data.value ?? v.data.key ?? '',
    }))
    .filter((v) => v.name !== '')
  return {
    fieldId,
    name: f.name ?? fieldId,
    required: f.required === true,
    hasDefaultValue: f.hasDefaultValue === true,
    type: f.schema?.type ?? null,
    items: f.schema?.items ?? null,
    custom: f.schema?.custom ?? null,
    allowedValues: f.allowedValues ? values.slice(0, MAX_ALLOWED_VALUES) : null,
    moreValues: values.length > MAX_ALLOWED_VALUES,
  }
}

// --- the client ------------------------------------------------------------------

/** Replaces the global `fetch` for every client built without its own, for tests
 * that drive the services above this module and never want to leave the process. */
let fetchOverride: FetchLike | undefined

export function setJiraFetchForTests(fetchImpl: FetchLike | undefined): void {
  fetchOverride = fetchImpl
}

export interface JiraClientOptions {
  /** The site, as normalizeSiteUrl returns it. */
  baseUrl: string
  email: string
  apiToken: string
  /** Required with `useGateway`. */
  cloudId?: string
  /** Go through api.atlassian.com instead of the site: what a scoped token needs. */
  useGateway?: boolean
  /** Defaults to the global `fetch`, looked up at call time so a test that
   * replaces `globalThis.fetch` after construction is still honoured. */
  fetch?: FetchLike
  /** Defaults to https://api.atlassian.com. Exists so a test can stand in for it. */
  gatewayOrigin?: string
  /** Per attempt. Defaults to 15s. */
  timeoutMs?: number
  /** Waits out a Retry-After. Defaults to a real timer; a test passes one that returns at once. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

interface CallOptions {
  signal?: AbortSignal
}

interface Exchange {
  operation: string
  method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  url: string
  /** Whether the credential goes with it. Only the public tenant lookup omits it. */
  authenticated: boolean
  body?: string
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** `Retry-After` in whole seconds, or undefined. The HTTP-date form is not worth
 * parsing: Jira sends seconds, and a date means a wait we would not take anyway. */
function retryAfterOf(response: Response): number | undefined {
  const header = response.headers.get('retry-after')
  if (header === null || !/^\d+(\.\d+)?$/.test(header.trim())) return undefined
  return Math.ceil(Number(header))
}

/** The body as text, read at most MAX_RESPONSE_BYTES deep. */
async function readBounded(response: Response): Promise<string | null> {
  if (!response.body) return response.text()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > MAX_RESPONSE_BYTES) return null
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return new TextDecoder().decode(bytes)
}

export function createJiraClient(opts: JiraClientOptions) {
  const siteUrl = opts.baseUrl.replace(/\/+$/, '')
  if (opts.useGateway && !(opts.cloudId && CLOUD_ID.test(opts.cloudId))) {
    throw new Error('A Jira gateway connection needs a valid cloud id')
  }
  const apiRoot = opts.useGateway
    ? `${(opts.gatewayOrigin ?? DEFAULT_GATEWAY_ORIGIN).replace(/\/+$/, '')}/ex/jira/${opts.cloudId}`
    : siteUrl
  const doFetch: FetchLike =
    opts.fetch ??
    ((input, init) => (fetchOverride ? fetchOverride(input, init) : globalThis.fetch(input, init)))
  const sleep = opts.sleep ?? defaultSleep
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS

  const basic = btoa(`${opts.email}:${opts.apiToken}`)
  // Every form the token (and the header built from it) can show up in.
  const secrets = [
    opts.apiToken,
    encodeURIComponent(opts.apiToken),
    basic,
    `Basic ${basic}`,
    btoa(opts.apiToken),
  ]

  /**
   * One HTTP exchange: `fetch`, then reading the body, under a single time limit
   * that is also tied to the caller's `signal`. Both steps sit in one try
   * because a connection dropped mid-body is the same failure as one before the
   * first byte.
   *
   * The work is raced against the signal rather than trusting `fetch` to honour
   * it: the real one does, but a substitute handed in through `opts.fetch` may
   * not, and a call that cannot time out would hang whoever awaits it — the
   * request that is checking a token included.
   */
  async function once(
    call: Exchange,
    callerSignal: AbortSignal | undefined,
  ): Promise<{ status: number; text: string | null; retryAfter?: number }> {
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
    let onAbort: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason)
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
    // Never awaited on its own: without a handler, an abort after the exchange
    // finished would be reported as an unhandled rejection.
    aborted.catch(() => {})
    try {
      const inFlight = (async () => {
        const response = await doFetch(call.url, {
          method: call.method,
          headers: {
            Accept: 'application/json',
            ...(call.authenticated && { Authorization: `Basic ${basic}` }),
            ...(call.body !== undefined && { 'Content-Type': 'application/json' }),
          },
          body: call.body,
          // Never followed: the Authorization header would go wherever a
          // redirect points, and a Jira API call has no honest reason to redirect.
          redirect: 'manual',
          signal,
        })
        return {
          status: response.status,
          retryAfter: retryAfterOf(response),
          text: await readBounded(response),
        }
      })()
      return await Promise.race([inFlight, aborted])
    } catch (error) {
      throw networkError(call.operation, error, callerSignal, timeout)
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  /** The exchange proper: one retry of a 429 whose Retry-After is short, then the
   * body parsed as JSON, or a typed error. */
  async function exchange(call: Exchange, options: CallOptions = {}): Promise<unknown> {
    let result = await once(call, options.signal)
    if (
      result.status === 429 &&
      result.retryAfter !== undefined &&
      result.retryAfter <= MAX_RETRY_WAIT_SECONDS
    ) {
      try {
        await sleep(result.retryAfter * 1000, options.signal)
      } catch {
        throw new JiraNetworkError(call.operation, 'aborted', 'was aborted')
      }
      result = await once(call, options.signal)
    }

    const { status, text: body } = result
    if (status >= 300 && status < 400) {
      throw new JiraNetworkError(
        call.operation,
        'bad_response',
        `answered with a redirect (HTTP ${status}); check the site address`,
      )
    }
    if (status < 200 || status >= 300) {
      throw new JiraApiError(
        call.operation,
        status,
        errorMessagesOf(body, secrets),
        result.retryAfter,
        fieldErrorsOf(body, secrets),
      )
    }
    // Edit, assign and transition answer 204 with nothing at all: success, and
    // nothing to parse.
    if (status === 204 || body === '') return null
    if (body === null) {
      throw new JiraNetworkError(
        call.operation,
        'bad_response',
        'answered with a body that is too large',
      )
    }
    try {
      return JSON.parse(body)
    } catch {
      throw new JiraNetworkError(
        call.operation,
        'bad_response',
        `answered HTTP ${status} with a body that is not JSON`,
      )
    }
  }

  const get = (operation: string, path: string, options?: CallOptions) =>
    exchange({ operation, method: 'GET', url: `${apiRoot}${path}`, authenticated: true }, options)

  const send = (
    operation: string,
    method: 'POST' | 'PUT' | 'DELETE',
    path: string,
    body: unknown,
    options?: CallOptions,
  ) =>
    exchange(
      {
        operation,
        method,
        url: `${apiRoot}${path}`,
        authenticated: true,
        ...(body !== undefined && { body: JSON.stringify(body) }),
      },
      options,
    )

  const issuePath = (key: string) => `/rest/api/3/issue/${encodeURIComponent(key)}`

  return {
    /** Who the token belongs to. The cheapest call that proves the credential. */
    myself: async (options?: CallOptions): Promise<JiraAccount> => {
      const parsed = parseResult(
        'myself',
        myselfSchema,
        await get('myself', '/rest/api/3/myself', options),
      )
      return {
        accountId: parsed.accountId,
        displayName: parsed.displayName ?? parsed.emailAddress ?? parsed.accountId,
        emailAddress: parsed.emailAddress ?? null,
      }
    },

    /**
     * The site's cloud id, from the public `/_edge/tenant_info`. Sent without
     * the credential: it is what a scoped token needs to find the gateway, asked
     * after the site has already refused the token, and the answer does not
     * depend on who asks.
     */
    tenantCloudId: async (options?: CallOptions): Promise<string> => {
      const parsed = parseResult(
        'tenant lookup',
        tenantInfoSchema,
        await exchange(
          {
            operation: 'tenant lookup',
            method: 'GET',
            url: `${siteUrl}/_edge/tenant_info`,
            authenticated: false,
          },
          options,
        ),
      )
      if (!CLOUD_ID.test(parsed.cloudId)) {
        throw new JiraNetworkError(
          'tenant lookup',
          'bad_response',
          'returned an unexpected cloud id',
        )
      }
      return parsed.cloudId
    },

    /**
     * JQL search, the enhanced endpoint (`/search/jql`). The older `/search` was
     * removed from Jira Cloud in 2025. It pages by token, not offset, and reports
     * no total.
     */
    searchJql: async (
      params: { jql: string; fields: string[]; maxResults: number; nextPageToken?: string },
      options?: CallOptions,
    ): Promise<JiraSearchPage> => {
      const raw = await exchange(
        {
          operation: 'search',
          method: 'POST',
          url: `${apiRoot}/rest/api/3/search/jql`,
          authenticated: true,
          body: JSON.stringify({
            jql: params.jql,
            fields: params.fields,
            maxResults: params.maxResults,
            ...(params.nextPageToken && { nextPageToken: params.nextPageToken }),
          }),
        },
        options,
      )
      const page = parseResult('search', searchResponseSchema, raw)
      return {
        issues: (page.issues ?? []).map((issue) =>
          toIssue(parseResult('search', rawIssueSchema, issue)),
        ),
        // `isLast` is the authority; a token alongside `isLast: true` is ignored.
        nextPageToken: page.isLast === true ? null : (page.nextPageToken ?? null),
      }
    },

    getIssue: async (key: string, fields: string[], options?: CallOptions): Promise<JiraIssue> => {
      const raw = await get(
        'issue',
        `/rest/api/3/issue/${encodeURIComponent(key)}?fields=${encodeURIComponent(fields.join(','))}`,
        options,
      )
      return toIssue(parseResult('issue', rawIssueSchema, raw))
    },

    /**
     * The latest `maxResults` comments, oldest first. Asked for newest first so
     * the ones that come back are the latest, then turned around for reading.
     */
    getComments: async (
      key: string,
      params: { maxResults: number },
      options?: CallOptions,
    ): Promise<JiraCommentPage> => {
      const raw = await get(
        'comments',
        `/rest/api/3/issue/${encodeURIComponent(key)}/comment?orderBy=-created&maxResults=${params.maxResults}`,
        options,
      )
      const page = parseResult('comments', commentsResponseSchema, raw)
      const comments = (page.comments ?? [])
        .map((c) => parseResult('comments', rawCommentSchema, c))
        .map(
          (c): JiraComment => ({
            id: c.id === undefined ? null : String(c.id),
            author: personName(c.author),
            created: isoOf(c.created),
            body: c.body ?? null,
          }),
        )
        .reverse()
      return { comments, total: Math.max(page.total ?? comments.length, comments.length) }
    },

    // --- writes, and the lookups that prepare them --------------------------------

    /** Creates an issue from Jira's own `fields` object. */
    createIssue: async (
      fields: Record<string, unknown>,
      options?: CallOptions,
    ): Promise<{ id: string; key: string }> => {
      const parsed = parseResult(
        'create issue',
        createdIssueSchema,
        await send('create issue', 'POST', '/rest/api/3/issue', { fields }, options),
      )
      return { id: parsed.id === undefined ? parsed.key : String(parsed.id), key: parsed.key }
    },

    /** Sets `fields` on an issue (PUT, 204). */
    editIssue: async (
      key: string,
      fields: Record<string, unknown>,
      options?: CallOptions,
    ): Promise<void> => {
      await send('edit issue', 'PUT', issuePath(key), { fields }, options)
    },

    /** Assigns the issue to `accountId`, or leaves it unassigned with null. */
    assignIssue: async (
      key: string,
      accountId: string | null,
      options?: CallOptions,
    ): Promise<void> => {
      await send('assign issue', 'PUT', `${issuePath(key)}/assignee`, { accountId }, options)
    },

    /** The transitions the issue can take now, with what each one's screen asks. */
    getTransitions: async (key: string, options?: CallOptions): Promise<JiraTransition[]> => {
      const page = parseResult(
        'transitions',
        transitionsSchema,
        await get(
          'transitions',
          `${issuePath(key)}/transitions?expand=transitions.fields`,
          options,
        ),
      )
      return (page.transitions ?? []).flatMap((raw) => {
        const parsed = rawTransitionSchema.safeParse(raw)
        if (!parsed.success || parsed.data.id === undefined) return []
        const t = parsed.data
        if (t.isAvailable === false) return []
        return [
          {
            id: String(t.id),
            name: t.name ?? String(t.id),
            to: {
              name: t.to?.name ?? null,
              statusCategory: statusCategoryOf(t.to?.statusCategory?.key),
            },
            fields: Object.entries(t.fields ?? {})
              .map(([id, field]) => fieldMetaOf(field, id))
              .filter((f): f is JiraFieldMeta => f !== null),
          },
        ]
      })
    },

    transitionIssue: async (
      key: string,
      transitionId: string,
      fields: Record<string, unknown> | undefined,
      options?: CallOptions,
    ): Promise<void> => {
      await send(
        'transition issue',
        'POST',
        `${issuePath(key)}/transitions`,
        {
          transition: { id: transitionId },
          ...(fields && Object.keys(fields).length > 0 && { fields }),
        },
        options,
      )
    },

    /** Adds a comment (an ADF body) and returns its id. */
    addComment: async (
      key: string,
      body: unknown,
      options?: CallOptions,
    ): Promise<{ id: string | null }> => {
      const parsed = parseResult(
        'add comment',
        createdCommentSchema,
        await send('add comment', 'POST', `${issuePath(key)}/comment`, { body }, options),
      )
      return { id: parsed.id === undefined ? null : String(parsed.id) }
    },

    /**
     * People who can be assigned issues in `project`, or the issue `issueKey`,
     * matching `query` (the start of a name or an email). Deactivated
     * accounts and app accounts are left out: neither can take the work.
     */
    findAssignableUsers: async (
      params: { query: string; project?: string; issueKey?: string; maxResults: number },
      options?: CallOptions,
    ): Promise<JiraUser[]> => {
      const search = new URLSearchParams({
        query: params.query,
        maxResults: String(params.maxResults),
      })
      if (params.issueKey) search.set('issueKey', params.issueKey)
      else if (params.project) search.set('project', params.project)
      const raw = await get('people', `/rest/api/3/user/assignable/search?${search}`, options)
      const list = parseResult('people', z.array(z.unknown()), raw)
      return list.flatMap((entry) => {
        const parsed = rawUserSchema.safeParse(entry)
        if (!parsed.success) return []
        const u = parsed.data
        // App and customer accounts cannot do the work; people can.
        if (u.accountType && u.accountType !== 'atlassian') return []
        if (u.active === false) return []
        return [
          {
            accountId: u.accountId,
            displayName: u.displayName ?? u.emailAddress ?? u.accountId,
            emailAddress: u.emailAddress ?? null,
          },
        ]
      })
    },

    /** A person's display name, by accountId; null when Jira does not know them. */
    userName: async (accountId: string, options?: CallOptions): Promise<string | null> => {
      try {
        const raw = await get(
          'user',
          `/rest/api/3/user?accountId=${encodeURIComponent(accountId)}`,
          options,
        )
        const parsed = rawUserSchema.safeParse(raw)
        return parsed.success ? (parsed.data.displayName ?? null) : null
      } catch (error) {
        if (error instanceof JiraApiError && error.isNotFound) return null
        throw error
      }
    },

    /** The issue types a project can create. */
    createMetaIssueTypes: async (
      projectKey: string,
      options?: CallOptions,
    ): Promise<JiraIssueTypeMeta[]> => {
      const page = parseResult(
        'issue types',
        issueTypesPageSchema,
        await get(
          'issue types',
          `/rest/api/3/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes?maxResults=100`,
          options,
        ),
      )
      return (page.issueTypes ?? []).flatMap((raw) => {
        const parsed = rawIssueTypeSchema.safeParse(raw)
        if (!parsed.success || parsed.data.id === undefined || !parsed.data.name) return []
        return [
          {
            id: String(parsed.data.id),
            name: parsed.data.name,
            subtask: parsed.data.subtask === true,
            description: parsed.data.description ?? null,
          },
        ]
      })
    },

    /** The fields creating an issue of this type in this project takes. */
    createMetaFields: async (
      projectKey: string,
      issueTypeId: string,
      options?: CallOptions,
    ): Promise<JiraFieldMeta[]> => {
      const page = parseResult(
        'issue fields',
        fieldsPageSchema,
        await get(
          'issue fields',
          `/rest/api/3/issue/createmeta/${encodeURIComponent(projectKey)}/issuetypes/${encodeURIComponent(issueTypeId)}?maxResults=200`,
          options,
        ),
      )
      return (page.fields ?? [])
        .map((raw) => fieldMetaOf(raw))
        .filter((f): f is JiraFieldMeta => f !== null)
    },

    /** Which of `permissions` the token's account has in `projectKey`, or, with
     * null, in any project at all. */
    myPermissions: async (
      projectKey: string | null,
      permissions: readonly string[],
      options?: CallOptions,
    ): Promise<Record<string, boolean>> => {
      const search = new URLSearchParams({ permissions: permissions.join(',') })
      if (projectKey) search.set('projectKey', projectKey)
      const parsed = parseResult(
        'permissions',
        permissionsSchema,
        await get('permissions', `/rest/api/3/mypermissions?${search}`, options),
      )
      return Object.fromEntries(
        permissions.map((p) => [p, parsed.permissions?.[p]?.havePermission === true]),
      )
    },
  }
}

export type JiraClient = ReturnType<typeof createJiraClient>

// --- helpers ---------------------------------------------------------------------

/**
 * Jira's own words for what was wrong, from an error body: `errorMessages` (a
 * list), `errors` (field → message), or a bare `message` (the gateway's form).
 * Empty when the body is not JSON, which is what an HTML error page from a
 * proxy looks like.
 */
function errorMessagesOf(body: string | null, secrets: string[]): string[] {
  if (!body) return []
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    return []
  }
  const parsed = z
    .looseObject({
      errorMessages: z.array(z.string()).catch([]),
      errors: z.record(z.string(), z.string()).catch({}),
      message: z.string().optional().catch(undefined),
    })
    .safeParse(json)
  if (!parsed.success) return []
  const { errorMessages, errors, message } = parsed.data
  return [...errorMessages, ...Object.values(errors), ...(message ? [message] : [])]
    .map((m) => tidyMessage(m, secrets))
    .filter((m) => m !== '')
    .slice(0, MAX_MESSAGES)
}

/** Jira's `errors` object (field id → message), tidied like the messages. */
function fieldErrorsOf(body: string | null, secrets: string[]): Record<string, string> {
  if (!body) return {}
  let json: unknown
  try {
    json = JSON.parse(body)
  } catch {
    return {}
  }
  const parsed = z
    .looseObject({ errors: z.record(z.string(), z.string()).catch({}) })
    .safeParse(json)
  if (!parsed.success) return {}
  return Object.fromEntries(
    Object.entries(parsed.data.errors)
      .slice(0, MAX_MESSAGES)
      .map(([field, message]) => [tidyMessage(field, secrets), tidyMessage(message, secrets)]),
  )
}

/**
 * A failed fetch as a JiraNetworkError. Which kind is read off the signals
 * rather than the error, whose name differs between runtimes: the caller's
 * signal firing is an abort, this client's own timer firing is a timeout, and
 * anything else never got a response.
 *
 * Only the error's name and code are kept. Its message can contain the URL.
 */
function networkError(
  operation: string,
  error: unknown,
  callerSignal: AbortSignal | undefined,
  timeout: AbortSignal,
): JiraNetworkError {
  if (callerSignal?.aborted) return new JiraNetworkError(operation, 'aborted', 'was aborted')
  if (timeout.aborted) return new JiraNetworkError(operation, 'timeout', 'timed out')
  const name = error instanceof Error ? error.name : 'unknown error'
  const code = (error as { code?: unknown } | null)?.code
  const suffix = typeof code === 'string' && /^[\w.-]{1,40}$/.test(code) ? ` (${code})` : ''
  return new JiraNetworkError(operation, 'network', `request failed: ${name}${suffix}`)
}

/** `result` parsed with `schema`, or a bad_response error that names the
 * offending fields but never echoes values. */
function parseResult<S extends z.ZodType>(
  operation: string,
  schema: S,
  result: unknown,
): z.infer<S> {
  const parsed = schema.safeParse(result)
  if (parsed.success) return parsed.data
  const fields = parsed.error.issues.map((i) => i.path.join('.') || '(root)').join(', ')
  throw new JiraNetworkError(operation, 'bad_response', `returned an unexpected result (${fields})`)
}
