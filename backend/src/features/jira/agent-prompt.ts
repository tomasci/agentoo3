// What a session's agent is told about Jira, and the MCP server that gives it
// the tools (agent-mcp.ts), for runner-options.ts to add to a turn's options.
//
// Only for a project that has a Jira connection: everything here is about what
// that project's agent may do there. The prompt part goes after the system
// prompt's dynamic boundary, since it holds the session's own drafts and
// changes, and is rebuilt every turn like the rest of the options: a draft
// a person sent between turns is in the next turn's prompt, with no
// announcement to stamp and nothing to undo if the turn fails.

import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { db } from '@/db/client'
import { jiraConnections, projectJira } from '@/db/schema'
import { describeJiraRequest, type JiraActionRow, recentActions } from './actions'
import { READ_TOOL_NAMES } from './agent-mcp'

/** The server's name, and so the prefix of its tools: `mcp__agentoo-jira__search`. */
export const JIRA_MCP_SERVER = 'agentoo-jira'

const SERVER_SCRIPT = fileURLToPath(new URL('./agent-mcp.ts', import.meta.url))

/** How many of the session's latest changes the prompt lists, besides every
 * draft still waiting. */
const RECENT_ACTIONS = 10

export interface SessionJira {
  siteUrl: string
  projectKeys: string[]
  agentChanges: boolean
  agentInstructions: string | null
}

/** The project's Jira, or null when it has none (or its connection is gone). */
export async function sessionJira(projectId: string): Promise<SessionJira | null> {
  const [row] = await db
    .select({
      siteUrl: jiraConnections.baseUrl,
      projectKeys: projectJira.projectKeys,
      agentChanges: projectJira.agentChanges,
      agentInstructions: projectJira.agentInstructions,
    })
    .from(projectJira)
    .innerJoin(jiraConnections, eq(jiraConnections.id, projectJira.connectionId))
    .where(eq(projectJira.projectId, projectId))
    .limit(1)
  return row ?? null
}

/** The stdio server for this session. `mode` decides whether it makes changes:
 * in a Talk turn ('qa') it only reads. */
export function jiraMcpServer(sessionId: string, apiBase: string, mode: 'code' | 'qa') {
  return {
    type: 'stdio' as const,
    // The Bun running this worker: the script is TypeScript, and Bun is the
    // one runtime certain to be here.
    command: process.execPath,
    args: [SERVER_SCRIPT],
    env: {
      AGENTOO_API_BASE: apiBase,
      AGENTOO_SESSION_ID: sessionId,
      AGENTOO_JIRA_TOOLS: mode === 'qa' ? 'read' : 'all',
    },
  }
}

/** The read tools, by their full names, for a Talk turn's allow list. */
export const JIRA_READ_TOOLS = READ_TOOL_NAMES.map((name) => `mcp__${JIRA_MCP_SERVER}__${name}`)

/** What a change did, in the past tense, from its result where it has one. */
function doneText(row: JiraActionRow): string {
  const r = row.result
  const key = r?.key ?? ('key' in row.request ? row.request.key : '?')
  switch (row.request.kind) {
    case 'create':
      return `created ${key}${r?.summary ? ` "${r.summary}"` : ''}`
    case 'edit':
      return `changed ${key}${r?.changed?.length ? ` (${r.changed.join(', ')})` : ''}`
    case 'assign':
      return `assigned ${key} to ${r?.assigneeAfter ?? 'nobody'}`
    case 'transition':
      return `moved ${key} to ${r?.status ?? row.request.to}`
    case 'comment':
      return `commented on ${key}`
    case 'open':
      return `opened ${key}`
  }
}

function activityLine(row: JiraActionRow): string {
  const what = describeJiraRequest(row.request)
  switch (row.state) {
    case 'draft':
      return `- Draft ${row.id}, waiting for the user: ${what}${row.error ? ` (the last send failed: ${row.error})` : ''}`
    case 'sending':
      return `- Draft ${row.id}, being sent: ${what}`
    case 'discarded':
      return `- Draft ${row.id}, discarded: ${what}`
    case 'done':
      return `- ${row.sentBy === 'user' ? 'Sent by the user' : 'Done'}: ${doneText(row)}`
  }
}

export async function jiraPromptBlock(sessionId: string, jira: SessionJira): Promise<string> {
  const keys =
    jira.projectKeys.length > 0
      ? `Jira projects ${jira.projectKeys.join(', ')}`
      : 'any Jira project on the site'
  const lines = [
    '<jira>',
    `This project works with Jira at ${jira.siteUrl}, in ${keys}. The ${JIRA_MCP_SERVER} tools read it` +
      (jira.agentChanges ? ' and change it.' : '.'),
    '',
    'How to work with it:',
    '- Read whenever it helps: search, open_task, find_people, create_options, transitions, drafts.',
    '- Open a task with open_task before acting on it or discussing it. What you remember of it may be out of date, and opening it shows it to the user under your reply.',
  ]
  if (jira.agentChanges) {
    lines.push(
      '- Change Jira only when the user asks for it (or an automation’s prompt does), never on your own initiative or as a side effect of other work. "Create a task for this", "assign it to Maksym", "move it to QA", "post a report on the tasks" are such requests.',
      '- Creating a task, commenting, and changing a description make drafts. Do not ask before drafting: draft, and tell the user it is ready under your reply. They send it with a button, or ask you to in a later message, and then you call send_draft. To change a draft, call the same tool again with its draftId.',
      '- Assigning and moving happen at once. For "move to QA" and the like, find the transition that fits with transitions; when none clearly does, say what is available rather than picking one.',
      '- When a person or a status could be more than one, do not guess. Do what is certain (for example, draft the task unassigned) and ask about the rest in your reply.',
      '- Write tasks and comments for teammates who were not in this conversation: what happens, where, how to reproduce, what was found or done, links to branches and pull requests. As many comments as the work needs, on each task it concerns.',
    )
    if (jira.projectKeys.length > 0) {
      lines.push(
        `- Changes stay within ${jira.projectKeys.join(', ')}; agentoo refuses any outside them.`,
      )
    }
  } else {
    lines.push(
      '- Changes to Jira are turned off for this project. If the user asks for one, say so: it can be turned on in the project’s Jira settings.',
    )
  }
  const instructions = jira.agentInstructions?.trim()
  if (instructions) {
    lines.push('', 'The team’s instructions for Jira work:', instructions)
  }
  const recent = await recentActions(sessionId, RECENT_ACTIONS)
  if (recent.length > 0) {
    lines.push('', 'Jira changes and drafts in this session so far:', ...recent.map(activityLine))
  }
  lines.push('</jira>')
  return lines.join('\n')
}
