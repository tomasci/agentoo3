import { z } from '@hono/zod-openapi'
import { jiraStatusCategorySchema, sessionFileSchema } from '@/features/attachments/schema'

// --- connections ---------------------------------------------------------------
//
// A connection is one Jira site plus the credential agentoo uses on it. It is
// global, like an SSH key, and a project points at one (project_jira below), so
// two work projects on the same site share one token and it is renewed in one
// place.
//
// The token is write-only. No schema in this file has a field for it on the
// way out: the API has no authentication and every agent session can call it,
// so a response that carried the token would hand it to every session.

export const jiraConnectionSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  kind: z.enum(['cloud']).openapi({ description: 'Only Jira Cloud for now' }),
  baseUrl: z.string().openapi({ description: 'The site, e.g. https://acme.atlassian.net' }),
  email: z.string(),
  accountName: z.string().nullable().openapi({
    description: 'Display name of the account the token belongs to, from the last verification',
  }),
  lastVerifiedAt: z.string().nullable(),
  lastError: z.string().nullable().openapi({
    description: 'Why the last verification failed; null when it succeeded',
  }),
  projectCount: z.number().int().openapi({ description: 'How many projects use this connection' }),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type JiraConnectionDto = z.infer<typeof jiraConnectionSchema>

export const jiraConnectionListSchema = z.object({
  connections: z.array(jiraConnectionSchema),
})

const baseUrlInput = z.string().trim().min(1).max(500).openapi({
  description:
    'The Jira site. A bare host (acme.atlassian.net) is taken as https; any path is dropped.',
})
const emailInput = z.string().trim().min(3).max(320)
const apiTokenInput = z.string().trim().min(1).max(4000)

export const createJiraConnectionSchema = z.object({
  name: z.string().trim().min(1).max(100).optional().openapi({
    description: "Defaults to the site's host name",
  }),
  baseUrl: baseUrlInput,
  email: emailInput,
  apiToken: apiTokenInput,
})
export type CreateJiraConnectionInput = z.infer<typeof createJiraConnectionSchema>

export const updateJiraConnectionSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    baseUrl: baseUrlInput.optional(),
    email: emailInput.optional(),
    apiToken: apiTokenInput.optional().openapi({
      description: 'Absent keeps the stored token. Present replaces it after a live check.',
    }),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' })
export type UpdateJiraConnectionInput = z.infer<typeof updateJiraConnectionSchema>

// --- per project ---------------------------------------------------------------

/** Jira project keys: a letter, then letters, digits or underscores. Uppercased
 * on the way in, since Jira's keys are and people type them either way. */
const projectKeyInput = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][A-Z0-9_]{0,49}$/, 'Not a Jira project key')

export const projectJiraSchema = z.object({
  connectionId: z.string().uuid().nullable().openapi({
    description: 'Null when the project has no Jira; the composer then offers files only',
  }),
  connection: z
    .object({
      id: z.string().uuid(),
      name: z.string(),
      baseUrl: z.string(),
      accountName: z.string().nullable(),
      lastError: z.string().nullable(),
    })
    .nullable(),
  projectKeys: z.array(z.string()).openapi({
    description: 'Jira projects this project works in. Empty means every project on the site.',
  }),
  defaultJql: z.string().nullable().openapi({
    description: 'An extra JQL filter ANDed onto every list and search. No ORDER BY.',
  }),
  agentChanges: z.boolean().openapi({
    description:
      "Whether the agent may change Jira (create, edit, assign, move, comment) within the project's keys",
  }),
  agentInstructions: z.string().nullable().openapi({
    description: "The team's rules for the agent's Jira work, put into its prompt as written",
  }),
})
export type ProjectJiraDto = z.infer<typeof projectJiraSchema>

/** How long the team's instructions to the agent may be. They go into every
 * turn's prompt. */
export const MAX_AGENT_INSTRUCTIONS_CHARS = 4000

export const putProjectJiraSchema = z.object({
  connectionId: z.string().uuid().nullable(),
  projectKeys: z.array(projectKeyInput).max(50).default([]),
  defaultJql: z.string().trim().max(2000).nullable().default(null),
  agentChanges: z.boolean().optional().openapi({ description: 'Absent keeps the current setting' }),
  agentInstructions: z
    .string()
    .trim()
    .max(MAX_AGENT_INSTRUCTIONS_CHARS)
    .nullable()
    .optional()
    .openapi({ description: 'Absent keeps the current text; null or empty clears it' }),
})
export type PutProjectJiraInput = z.infer<typeof putProjectJiraSchema>

// --- issues --------------------------------------------------------------------

export const jiraIssueKeySchema = z
  .string()
  .trim()
  .max(64)
  .regex(/^[A-Za-z][A-Za-z0-9_]*-[0-9]+$/, 'Not a Jira issue key')
  .transform((v) => v.toUpperCase())

export const jiraIssueSummarySchema = z.object({
  key: z.string(),
  id: z.string(),
  summary: z.string(),
  status: z.string().nullable(),
  statusCategory: jiraStatusCategorySchema,
  issueType: z.string().nullable(),
  priority: z.string().nullable(),
  assignee: z.string().nullable(),
  updatedAt: z.string().nullable(),
  url: z.string(),
})
export type JiraIssueSummaryDto = z.infer<typeof jiraIssueSummarySchema>

export const jiraIssueTabSchema = z.enum(['mine', 'recent', 'all'])
export type JiraIssueTab = z.infer<typeof jiraIssueTabSchema>

export const jiraIssueListQuerySchema = z.object({
  q: z
    .string()
    .trim()
    .max(200)
    .optional()
    .openapi({
      param: { name: 'q', in: 'query' },
      description:
        'Search text: an issue key (AB-1234), a bare number (1234, when the project has one ' +
        'Jira project key), or words from the summary. When present, `tab` is ignored and the ' +
        "whole project's scope is searched.",
    }),
  tab: jiraIssueTabSchema.default('mine').openapi({
    param: { name: 'tab', in: 'query' },
    description:
      "'mine' = assigned to me and not done; 'recent' = issues I viewed recently; 'all' = " +
      "everything in the project's scope",
  }),
  cursor: z
    .string()
    .max(4000)
    .optional()
    .openapi({
      param: { name: 'cursor', in: 'query' },
      description: 'nextCursor of the last page',
    }),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(50)
    .default(25)
    .openapi({ param: { name: 'limit', in: 'query' } }),
})
export type JiraIssueListQuery = z.infer<typeof jiraIssueListQuerySchema>

export const jiraIssueListSchema = z.object({
  issues: z.array(jiraIssueSummarySchema),
  nextCursor: z.string().nullable().openapi({
    description: 'Pass back as `cursor` for the next page; null on the last one',
  }),
})
export type JiraIssueListDto = z.infer<typeof jiraIssueListSchema>

export const jiraIssueDetailSchema = jiraIssueSummarySchema.extend({
  issueUpdatedAt: z.string().nullable(),
  markdown: z.string().openapi({
    description:
      'The issue rendered as Markdown — byte for byte what attaching it would save for the agent',
  }),
})
export type JiraIssueDetailDto = z.infer<typeof jiraIssueDetailSchema>

// --- attaching to a session ------------------------------------------------------

export const attachJiraIssueBodySchema = z.object({
  key: jiraIssueKeySchema,
})

export const attachJiraIssueResultSchema = z.object({
  file: sessionFileSchema,
  alreadyInSession: z.boolean().openapi({
    description:
      'True when an identical copy (the task has not changed in Jira) was already attached to ' +
      'an earlier message in this session, so nothing new was added for the next one',
  }),
})
export type AttachJiraIssueResultDto = z.infer<typeof attachJiraIssueResultSchema>
