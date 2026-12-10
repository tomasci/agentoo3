// The agent's Jira tools: a stdio MCP server the session runner starts for a
// session whose project has Jira (runner-options.ts), one process per turn.
//
// It is a thin client of agentoo's own API and knows nothing else: no database,
// no token, no rules. Every tool is one request to /api/sessions/{id}/jira/...,
// where the backend holds the Jira credential and decides what is allowed
// (features/jira/actions.ts). That is on purpose. The API has no authentication
// and the agent could call those routes with curl just as well, so a rule kept
// here would be a suggestion; this only saves the agent from learning the HTTP.
//
// Imports nothing from the app, so starting it reads no app config and opens no
// database connection: it runs with three environment variables.
//
//   AGENTOO_API_BASE     e.g. http://127.0.0.1:8000/api
//   AGENTOO_SESSION_ID   the session it works for
//   AGENTOO_JIRA_TOOLS   'all', or 'read' in a Talk turn (no changes offered)
//
// The protocol is MCP over stdio: one JSON-RPC 2.0 message per line.

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const SERVER_INFO = { name: 'agentoo-jira', version: '1.0.0' }

/** A request to our own API that takes longer than this has stalled. Jira's own
 * calls are capped at 15 s each, and a change makes a few. */
const REQUEST_TIMEOUT_MS = 90_000

type Json = Record<string, unknown>

interface Tool {
  name: string
  description: string
  inputSchema: Json
  /** Read tools work in every mode; the rest only in a Code turn. Every tool is
   * listed in both, so the tool list (and with it the prompt cache of a long
   * session) is the same whichever mode a turn runs in — runner-options.ts
   * keeps Talk and Code apart the same way. */
  read: boolean
  call: (args: Json) => Promise<string>
}

// --- talking to agentoo ---------------------------------------------------------

class ToolError extends Error {}

function env(name: string): string {
  const value = process.env[name]
  if (!value) throw new ToolError(`${name} is not set; this session was not given Jira tools`)
  return value
}

async function api(method: 'GET' | 'POST' | 'PUT', path: string, body?: Json): Promise<Json> {
  const base = env('AGENTOO_API_BASE').replace(/\/+$/, '')
  const session = encodeURIComponent(env('AGENTOO_SESSION_ID'))
  let response: Response
  try {
    response = await fetch(`${base}/sessions/${session}/jira${path}`, {
      method,
      headers: { Accept: 'application/json', ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new ToolError(
      `agentoo's API could not be reached (${error instanceof Error ? error.name : 'error'})`,
    )
  }
  const text = await response.text()
  let parsed: unknown = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    // Reported below with the status.
  }
  if (!response.ok) {
    const failure = parsed as { error?: unknown; issues?: unknown } | null
    const message = typeof failure?.error === 'string' ? failure.error : `HTTP ${response.status}`
    const issues = Array.isArray(failure?.issues)
      ? failure.issues
          .map((i) => {
            const issue = i as { path?: unknown; message?: unknown }
            const where = Array.isArray(issue.path) ? issue.path.join('.') : ''
            return `${where ? `${where}: ` : ''}${String(issue.message ?? '')}`
          })
          .join('; ')
      : ''
    throw new ToolError(issues ? `${message} (${issues})` : message)
  }
  return (parsed ?? {}) as Json
}

const query = (params: Record<string, unknown>): string => {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

const pretty = (value: unknown): string => JSON.stringify(value, null, 2)

/** An action as the agent reads it: what happened first, then the record. */
function actionText(action: Json): string {
  const { note, request, result, ...rest } = action
  return [
    typeof note === 'string' ? note : '',
    pretty({ id: rest.id, kind: rest.kind, state: rest.state, result, request }),
  ]
    .filter(Boolean)
    .join('\n\n')
}

/**
 * What a change tool sends: the request, minus the tool-only draftId.
 *
 * Revising a draft changes only the fields passed: they are laid over the
 * draft's own request here, so "assign it to Maksym" is `{ draftId, assignee }`
 * and the description, labels and the rest stay as drafted. The backend takes
 * a whole request either way, and checks the result like a new one.
 */
async function submit(kind: string, args: Json): Promise<string> {
  const { draftId, ...given } = args
  let request: Json = { kind, ...given }
  if (typeof draftId === 'string' && draftId) {
    const { actions } = (await api('GET', '/actions')) as { actions?: Json[] }
    const draft = (actions ?? []).find((a) => a.id === draftId)
    if (!draft)
      throw new ToolError(`No draft ${draftId} in this session; the drafts tool lists them`)
    if (draft.kind !== kind)
      throw new ToolError(`Draft ${draftId} is a ${draft.kind}, not a ${kind}`)
    request = { ...(draft.request as Json), ...given, kind }
  }
  const action = await api('POST', '/actions', {
    request,
    actor: 'agent',
    ...(typeof draftId === 'string' && draftId && { draftId }),
  })
  return actionText(action)
}

// --- the tools ------------------------------------------------------------------

const string = (description: string): Json => ({ type: 'string', description })
const strings = (description: string): Json => ({
  type: 'array',
  items: { type: 'string' },
  description,
})
const extraFields: Json = {
  type: 'object',
  additionalProperties: true,
  description:
    'Raw Jira field values by field id, exactly as Jira takes them, for fields the other ' +
    'parameters do not cover: {"customfield_10020": 42, "duedate": "2026-12-31"}. ' +
    'create_options lists a type’s fields.',
}
const draftId = string(
  'Revise this draft instead of making a new one (the id a previous call returned). Only the fields you pass change; the rest stay as drafted.',
)
const markdownNote =
  'Markdown: headings, lists, tables, code blocks, links. Mention someone with ' +
  '[~accountid:<accountId>] (from find_people). Do not sign it; agentoo adds an "— Agentoo" ' +
  'line itself.'

const TOOLS: Tool[] = [
  {
    name: 'search',
    read: true,
    description:
      "Search this project's Jira tasks. `query` takes a key (AB-123), a number, or words from " +
      'the summary; `jql` takes JQL (no ORDER BY), ANDed with the project’s scope. With neither, ' +
      'the most recently updated tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        query: string('A key, a number, or words'),
        jql: string('JQL, e.g. assignee = currentUser() AND statusCategory != Done'),
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 20' },
      },
      additionalProperties: false,
    },
    call: async (args) =>
      pretty(
        await api('GET', `/search${query({ q: args.query, jql: args.jql, limit: args.limit })}`),
      ),
  },
  {
    name: 'open_task',
    read: true,
    description:
      'Read a Jira task in full (description, comments, links) as it is in Jira now. Its copy ' +
      'is kept in the session and shown to the user under your reply, so open every task you ' +
      'work on or talk about, rather than guessing from a search result.',
    inputSchema: {
      type: 'object',
      properties: { key: string('The issue key, e.g. AB-123') },
      required: ['key'],
      additionalProperties: false,
    },
    call: async (args) => {
      const task = await api('POST', '/open', { key: args.key })
      const header = [
        `${task.key} — ${task.summary} (${task.status ?? 'no status'})`,
        String(task.url),
        task.path ? `Session copy: ${task.path}` : '',
      ]
        .filter(Boolean)
        .join('\n')
      return `${header}\n\n${task.markdown}`
    },
  },
  {
    name: 'find_people',
    read: true,
    description:
      'Find people who can be assigned, by the start of their name or email. Returns accountIds, ' +
      'which assign_task and mentions take. Jira matches the spelling in their profile, so try ' +
      'other spellings (Maksym / Maxim / Максим) before saying nobody matched. If more than one ' +
      'person could be meant, do not pick: ask the user which.',
    inputSchema: {
      type: 'object',
      properties: {
        query: string('Start of a name or an email'),
        issueKey: string('People assignable to this issue'),
        project: string(
          "People assignable in this Jira project (default: the project's first key)",
        ),
      },
      required: ['query'],
      additionalProperties: false,
    },
    call: async (args) =>
      pretty(
        await api(
          'GET',
          `/people${query({ query: args.query, issueKey: args.issueKey, project: args.project })}`,
        ),
      ),
  },
  {
    name: 'create_options',
    read: true,
    description:
      'What creating a task takes: the issue types of a Jira project, and with `issueType`, its ' +
      'fields — which are required, and the values they allow (priorities, components, options).',
    inputSchema: {
      type: 'object',
      properties: {
        project: string("Jira project key (default: the project's first key)"),
        issueType: string('Issue type name or id, e.g. Bug'),
      },
      additionalProperties: false,
    },
    call: async (args) =>
      pretty(
        await api(
          'GET',
          `/create-options${query({ project: args.project, issueType: args.issueType })}`,
        ),
      ),
  },
  {
    name: 'transitions',
    read: true,
    description:
      'Where a task can move from its current status: each transition, the status it leads to, ' +
      'and fields it requires.',
    inputSchema: {
      type: 'object',
      properties: { key: string('The issue key') },
      required: ['key'],
      additionalProperties: false,
    },
    call: async (args) => pretty(await api('GET', `/transitions${query({ key: args.key })}`)),
  },
  {
    name: 'drafts',
    read: true,
    description:
      'The Jira changes made from this session and the drafts still waiting for the user, ' +
      'oldest first.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    call: async () => {
      const { actions } = (await api('GET', '/actions')) as { actions?: Json[] }
      const list = (actions ?? []).filter((a) => a.kind !== 'open')
      return list.length === 0 ? 'Nothing yet.' : pretty(list)
    },
  },
  {
    name: 'create_task',
    read: false,
    description:
      'Create a Jira task. It is saved as a DRAFT, not sent: the user sees it under your reply ' +
      'with Send, Edit and Discard. Write a summary a teammate understands without this ' +
      'conversation, and a description with what is known: what happens, where, how to ' +
      'reproduce, what was expected, evidence. Follow the team’s conventions in your prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        project: string('Jira project key; may be left out when the project has only one'),
        issueType: string('Issue type name, e.g. Bug, Task, Story'),
        summary: string('One line'),
        description: string(markdownNote),
        assignee: {
          type: ['string', 'null'],
          description: "accountId from find_people, 'me', or null for nobody",
        },
        priority: string('Priority name, e.g. High'),
        labels: strings('Labels'),
        components: strings('Component names'),
        parent: string('Parent issue key: the epic, or the issue a subtask belongs to'),
        fields: extraFields,
        draftId,
      },
      required: ['issueType', 'summary'],
      additionalProperties: false,
    },
    call: (args) => submit('create', args),
  },
  {
    name: 'edit_task',
    read: false,
    description:
      'Change fields of a Jira task. Summary, priority, labels and components change at once; a ' +
      'change to the description is saved as a DRAFT for the user to send. The description is ' +
      "appended to by default; 'replace' rewrites it whole (refused when it holds images or " +
      'attachments Markdown cannot carry).',
    inputSchema: {
      type: 'object',
      properties: {
        key: string('The issue key'),
        summary: string('New summary'),
        description: string(markdownNote),
        descriptionMode: {
          type: 'string',
          enum: ['append', 'replace'],
          description: 'Default append',
        },
        priority: string('Priority name'),
        labels: strings('The full new set of labels'),
        components: strings('The full new set of component names'),
        fields: extraFields,
        draftId,
      },
      required: ['key'],
      additionalProperties: false,
    },
    call: (args) => submit('edit', args),
  },
  {
    name: 'assign_task',
    read: false,
    description:
      'Assign a Jira task, at once. `assignee` is an accountId from find_people, "me" for the ' +
      'user, or null to unassign.',
    inputSchema: {
      type: 'object',
      properties: {
        key: string('The issue key'),
        assignee: { type: ['string', 'null'], description: "accountId, 'me', or null" },
      },
      required: ['key', 'assignee'],
      additionalProperties: false,
    },
    call: (args) => submit('assign', args),
  },
  {
    name: 'move_task',
    read: false,
    description:
      'Move a Jira task to another status, at once. `to` is a transition id, or the name of a ' +
      'transition or of the status it leads to ("Ready for QA"); when nothing matches, nothing ' +
      'changes and the available ones come back. Use transitions first when unsure.',
    inputSchema: {
      type: 'object',
      properties: {
        key: string('The issue key'),
        to: string('Transition id, transition name or target status name'),
        fields: extraFields,
      },
      required: ['key', 'to'],
      additionalProperties: false,
    },
    call: (args) => submit('transition', args),
  },
  {
    name: 'comment',
    read: false,
    description:
      'Comment on a Jira task. Saved as a DRAFT for the user to send. Write for the people on ' +
      'the task: what was done or found, links to the branch or pull request, what is left. ' +
      'Several tasks, or several separate points, can each get their own comment.',
    inputSchema: {
      type: 'object',
      properties: {
        key: string('The issue key'),
        body: string(markdownNote),
        draftId,
      },
      required: ['key', 'body'],
      additionalProperties: false,
    },
    call: (args) => submit('comment', args),
  },
  {
    name: 'send_draft',
    read: false,
    description:
      'Send a draft to Jira. Only when the user asked you to in a message written after the ' +
      'draft was made ("send it", "post the comments"); agentoo refuses otherwise.',
    inputSchema: {
      type: 'object',
      properties: { draftId: string('The draft’s id') },
      required: ['draftId'],
      additionalProperties: false,
    },
    call: async (args) =>
      actionText(
        await api('POST', `/actions/${encodeURIComponent(String(args.draftId))}/send`, {
          actor: 'agent',
        }),
      ),
  },
  {
    name: 'discard_draft',
    read: false,
    description: 'Discard a draft that will not be sent.',
    inputSchema: {
      type: 'object',
      properties: { draftId: string('The draft’s id') },
      required: ['draftId'],
      additionalProperties: false,
    },
    call: async (args) =>
      actionText(
        await api('POST', `/actions/${encodeURIComponent(String(args.draftId))}/discard`, {
          actor: 'agent',
        }),
      ),
  },
]

export const TOOL_NAMES = TOOLS.map((t) => t.name)
export const READ_TOOL_NAMES = TOOLS.filter((t) => t.read).map((t) => t.name)

// --- the protocol ---------------------------------------------------------------

interface Message {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Json
}

export async function handleMessage(
  message: Message,
  mode: string | undefined,
): Promise<Json | null> {
  // A notification (no id) is never answered.
  if (message.id === undefined || message.id === null) return null
  const reply = (result: Json) => ({ jsonrpc: '2.0', id: message.id, result })
  const fail = (code: number, text: string) => ({
    jsonrpc: '2.0',
    id: message.id,
    error: { code, message: text },
  })

  switch (message.method) {
    case 'initialize': {
      const asked = String(message.params?.protocolVersion ?? '')
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      })
    }
    case 'ping':
      return reply({})
    case 'tools/list':
      return reply({
        tools: TOOLS.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: { readOnlyHint: t.read, destructiveHint: false, openWorldHint: true },
        })),
      })
    case 'tools/call': {
      const name = String(message.params?.name ?? '')
      const tool = TOOLS.find((t) => t.name === name)
      if (!tool)
        return reply({ content: [{ type: 'text', text: `No tool named ${name}` }], isError: true })
      if (!tool.read && mode === 'read') {
        const text =
          `${name} changes Jira, and this turn is in Talk mode, which only reads. Tell the user ` +
          'what you would change; it happens when they ask for it as a task (Code mode).'
        return reply({ content: [{ type: 'text', text }], isError: true })
      }
      const args = (message.params?.arguments ?? {}) as Json
      try {
        return reply({ content: [{ type: 'text', text: await tool.call(args) }] })
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        return reply({ content: [{ type: 'text', text }], isError: true })
      }
    }
    default:
      return fail(-32601, `Method not found: ${message.method}`)
  }
}

async function main(): Promise<void> {
  const mode = process.env.AGENTOO_JIRA_TOOLS
  const decoder = new TextDecoder()
  let buffered = ''
  const write = (value: Json) => process.stdout.write(`${JSON.stringify(value)}\n`)

  // Calls are answered as they finish, not in order: MCP matches by id, and a
  // slow Jira call must not hold up a ping.
  const handle = (line: string) => {
    let message: Message
    try {
      message = JSON.parse(line) as Message
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    void handleMessage(message, mode).then((answer) => {
      if (answer) write(answer)
    })
  }

  for await (const chunk of Bun.stdin.stream()) {
    buffered += decoder.decode(chunk, { stream: true })
    let newline = buffered.indexOf('\n')
    while (newline !== -1) {
      const line = buffered.slice(0, newline).trim()
      buffered = buffered.slice(newline + 1)
      if (line) handle(line)
      newline = buffered.indexOf('\n')
    }
  }
}

if (import.meta.main) await main()
