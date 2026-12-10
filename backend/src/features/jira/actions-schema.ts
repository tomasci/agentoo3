import { z } from '@hono/zod-openapi'
import { jiraStatusCategorySchema } from '@/features/attachments/schema'
import { MAX_MARKDOWN_CHARS } from './markdown-to-adf'
import { jiraIssueKeySchema, jiraIssueSummarySchema } from './schema'

// What the agent can ask of Jira, and the log of what it did.
//
// Every change goes through POST /sessions/{id}/jira/actions as one of the
// requests below, whether the agent's MCP server sends it or a person presses
// Send on a draft. The request is stored as it came (actions.ts), so a draft
// is the request itself, waiting, and what a person edits before sending is
// that same object.

const projectKeyField = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][A-Z0-9_]{0,49}$/, 'Not a Jira project key')

const markdown = (description: string) =>
  z.string().max(MAX_MARKDOWN_CHARS).openapi({ description })

/** An accountId from the people lookup, `me` for the token's own account, or
 * null for nobody. */
const assigneeField = z.string().trim().min(1).max(128).nullable().openapi({
  description:
    "An accountId from the people lookup, 'me' for the connection's own account, or null for unassigned",
})

/** Raw Jira fields for whatever the named ones do not cover (a custom field,
 * a due date). Passed through as given; Jira validates them. */
const extraFields = z
  .record(z.string().min(1).max(100), z.unknown())
  .refine((v) => Object.keys(v).length <= 30, 'At most 30 extra fields')
  .openapi({
    description:
      'Raw Jira field values keyed by field id (customfield_10020, duedate, ...), as Jira takes them',
  })

const names = z.array(z.string().trim().min(1).max(255)).max(50)

export const createIssueRequestSchema = z.object({
  kind: z.literal('create'),
  project: projectKeyField.optional().openapi({
    description: "Defaults to the project's only Jira key, when it has exactly one",
  }),
  issueType: z.string().trim().min(1).max(100).openapi({ description: 'Issue type name or id' }),
  summary: z.string().trim().min(1).max(255),
  description: markdown('Markdown').optional(),
  assignee: assigneeField.optional(),
  priority: z.string().trim().min(1).max(100).optional().openapi({ description: 'Priority name' }),
  labels: names.optional(),
  components: names.optional().openapi({ description: 'Component names' }),
  parent: jiraIssueKeySchema
    .optional()
    .openapi({ description: 'Parent issue key (an epic, or the issue of a subtask)' }),
  fields: extraFields.optional(),
})

export const editIssueRequestSchema = z
  .object({
    kind: z.literal('edit'),
    key: jiraIssueKeySchema,
    summary: z.string().trim().min(1).max(255).optional(),
    description: markdown('Markdown').optional(),
    descriptionMode: z.enum(['replace', 'append']).default('append').openapi({
      description:
        "'append' adds `description` at the end of what is there; 'replace' rewrites it whole",
    }),
    priority: z.string().trim().min(1).max(100).optional(),
    labels: names.optional().openapi({ description: 'The full new set of labels' }),
    components: names.optional().openapi({ description: 'The full new set of component names' }),
    fields: extraFields.optional(),
  })
  .refine(
    (v) =>
      [v.summary, v.description, v.priority, v.labels, v.components, v.fields].some(
        (f) => f !== undefined,
      ),
    { message: 'Nothing to change' },
  )

export const assignIssueRequestSchema = z.object({
  kind: z.literal('assign'),
  key: jiraIssueKeySchema,
  assignee: assigneeField,
})

export const transitionIssueRequestSchema = z.object({
  kind: z.literal('transition'),
  key: jiraIssueKeySchema,
  to: z.string().trim().min(1).max(255).openapi({
    description:
      'A transition id, or the name of a transition or of the status it leads to (case does not matter)',
  }),
  fields: extraFields.optional().openapi({
    description: "Values for fields the transition's screen requires (resolution, ...)",
  }),
})

export const commentRequestSchema = z.object({
  kind: z.literal('comment'),
  key: jiraIssueKeySchema,
  body: markdown('The comment, in Markdown').pipe(z.string().trim().min(1)),
})

export const jiraActionRequestSchema = z
  .discriminatedUnion('kind', [
    createIssueRequestSchema,
    editIssueRequestSchema,
    assignIssueRequestSchema,
    transitionIssueRequestSchema,
    commentRequestSchema,
  ])
  .openapi('JiraActionRequest')
export type JiraActionRequest = z.infer<typeof jiraActionRequestSchema>

/** A task the agent opened: not a change, but logged with them so the
 * transcript shows it under the turn that read it. */
export interface JiraOpenRequest {
  kind: 'open'
  key: string
}

export type StoredJiraRequest = JiraActionRequest | JiraOpenRequest

export const jiraActionKindSchema = z.enum([
  'open',
  'create',
  'edit',
  'assign',
  'transition',
  'comment',
])
export type JiraActionKind = z.infer<typeof jiraActionKindSchema>

/**
 * - `draft`: waiting for a person (create, comment, and an edit that touches
 *   the description).
 * - `sending`: a draft on its way to Jira. Claimed atomically, so a double
 *   click cannot create the same task twice.
 * - `done`: Jira has it.
 * - `discarded`: a draft nobody sent.
 */
export const jiraActionStateSchema = z.enum(['draft', 'sending', 'done', 'discarded'])
export type JiraActionState = z.infer<typeof jiraActionStateSchema>

export const jiraActionResultSchema = z.object({
  key: z.string(),
  url: z.string(),
  summary: z.string().nullable(),
  status: z.string().nullable(),
  statusCategory: jiraStatusCategorySchema,
  /** For a transition: where it was before. */
  fromStatus: z.string().nullable().optional(),
  /** For an assign: who had it before, and who has it now. */
  assigneeBefore: z.string().nullable().optional(),
  assigneeAfter: z.string().nullable().optional(),
  /** For a comment: its id, and a link straight to it. */
  commentId: z.string().nullable().optional(),
  commentUrl: z.string().nullable().optional(),
  /** For an edit: which fields changed. */
  changed: z.array(z.string()).optional(),
  /** The session's copy of the task after the change (or as it was opened). */
  fileId: z.string().uuid().nullable(),
})
export type JiraActionResult = z.infer<typeof jiraActionResultSchema>

/** What a card needs to say about an action in words a person reads: the task
 * it is about as it stood, and the assignee by name rather than by accountId.
 * Taken when the action was made; not kept current. */
export const jiraActionContextSchema = z.object({
  target: z
    .object({
      key: z.string(),
      summary: z.string(),
      status: z.string().nullable(),
      statusCategory: jiraStatusCategorySchema,
    })
    .nullable(),
  assigneeName: z.string().nullable().optional().openapi({
    description: "The display name for the request's assignee, when it names one",
  }),
})
export type JiraActionContext = z.infer<typeof jiraActionContextSchema>

export const jiraActionSchema = z
  .object({
    id: z.string().uuid(),
    sessionId: z.string().uuid(),
    turnId: z.string().uuid().nullable().openapi({
      description: 'The prompt whose turn made this, so the transcript can show it under that turn',
    }),
    kind: jiraActionKindSchema,
    state: jiraActionStateSchema,
    /** The request as stored: for a draft, what Send will do. */
    request: z.record(z.string(), z.unknown()),
    result: jiraActionResultSchema.nullable(),
    context: jiraActionContextSchema.nullable(),
    error: z.string().nullable().openapi({
      description: 'Why the last attempt to send a draft failed; null otherwise',
    }),
    /** Who sent it: the agent, or a person pressing Send. Null while a draft. */
    sentBy: z.enum(['agent', 'user']).nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    doneAt: z.string().nullable(),
    note: z.string().optional().openapi({
      description: 'For the agent: what happened and what to do next. Not shown in the app.',
    }),
  })
  .openapi('JiraAction')
export type JiraActionDto = z.infer<typeof jiraActionSchema>

export const jiraActionListSchema = z.object({ actions: z.array(jiraActionSchema) })

export const jiraActorSchema = z.enum(['agent', 'user']).default('user').openapi({
  description:
    "Who is asking. The agent's own tools say 'agent': it may not send a draft before the person has written again since it was made.",
})

export const submitJiraActionBodySchema = z.object({
  request: jiraActionRequestSchema,
  actor: jiraActorSchema,
  draftId: z.string().uuid().optional().openapi({
    description: 'Revise this draft instead of making a new one (same kind)',
  }),
})

export const sendJiraDraftBodySchema = z.object({ actor: jiraActorSchema })

export const reviseJiraDraftBodySchema = z.object({ request: jiraActionRequestSchema })

// --- reads for the agent -------------------------------------------------------

export const agentSearchQuerySchema = z.object({
  q: z
    .string()
    .trim()
    .max(200)
    .optional()
    .openapi({ param: { name: 'q', in: 'query' }, description: 'A key, a number or words' }),
  jql: z
    .string()
    .trim()
    .max(2000)
    .optional()
    .openapi({
      param: { name: 'jql', in: 'query' },
      description: "JQL ANDed with the project's scope. No ORDER BY.",
    }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .openapi({ param: { name: 'limit', in: 'query' } }),
})

export const agentSearchResultSchema = z.object({
  issues: z.array(jiraIssueSummarySchema),
  more: z.boolean().openapi({ description: 'More matched than were returned' }),
})

export const openJiraIssueBodySchema = z.object({ key: jiraIssueKeySchema })

export const openJiraIssueResultSchema = z.object({
  key: z.string(),
  summary: z.string(),
  status: z.string().nullable(),
  url: z.string(),
  path: z.string().nullable().openapi({ description: "The session's copy on disk" }),
  markdown: z.string().openapi({ description: 'The task as Markdown, cut short when very long' }),
  truncated: z.boolean(),
})
export type OpenJiraIssueResultDto = z.infer<typeof openJiraIssueResultSchema>

export const peopleQuerySchema = z.object({
  query: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .openapi({ param: { name: 'query', in: 'query' }, description: 'Start of a name or an email' }),
  issueKey: jiraIssueKeySchema.optional().openapi({ param: { name: 'issueKey', in: 'query' } }),
  project: projectKeyField.optional().openapi({ param: { name: 'project', in: 'query' } }),
})

export const jiraPersonSchema = z.object({
  accountId: z.string(),
  displayName: z.string(),
  email: z.string().nullable(),
})

export const peopleResultSchema = z.object({ people: z.array(jiraPersonSchema) })

export const createOptionsQuerySchema = z.object({
  project: projectKeyField.optional().openapi({ param: { name: 'project', in: 'query' } }),
  issueType: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .openapi({ param: { name: 'issueType', in: 'query' }, description: 'Name or id' }),
})

export const jiraFieldSchema = z.object({
  fieldId: z.string(),
  name: z.string(),
  required: z.boolean(),
  hasDefaultValue: z.boolean(),
  type: z.string().nullable(),
  allowedValues: z.array(z.string()).nullable(),
  moreValues: z.boolean(),
})

export const createOptionsResultSchema = z.object({
  project: z.string(),
  issueTypes: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      subtask: z.boolean(),
      description: z.string().nullable(),
    }),
  ),
  issueType: z.object({ id: z.string(), name: z.string() }).nullable(),
  fields: z.array(jiraFieldSchema).nullable().openapi({
    description: 'The chosen issue type’s fields, required ones first; null without one',
  }),
})

export const transitionsQuerySchema = z.object({
  key: jiraIssueKeySchema.openapi({ param: { name: 'key', in: 'query' } }),
})

export const transitionsResultSchema = z.object({
  key: z.string(),
  status: z.string().nullable(),
  transitions: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      to: z.string().nullable(),
      toCategory: jiraStatusCategorySchema,
      requiredFields: z.array(jiraFieldSchema),
    }),
  ),
})

export const jiraPermissionsSchema = z.object({
  checks: z.array(
    z.object({
      projectKey: z
        .string()
        .nullable()
        .openapi({ description: 'Null: checked across every project' }),
      browse: z.boolean(),
      create: z.boolean(),
      edit: z.boolean(),
      transition: z.boolean(),
      assign: z.boolean(),
      comment: z.boolean(),
    }),
  ),
})
export type JiraPermissionsDto = z.infer<typeof jiraPermissionsSchema>
