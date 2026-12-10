import { z } from 'zod'
import { isProjectKey, MAX_PROJECT_KEYS, parseProjectKeys } from '../lib/project-keys'

// A word `ORDER BY` anywhere in the extra filter. The list is always sorted by
// the server (newest update first, or last viewed first for "Recent"), and a
// filter that carried its own ordering would be glued into the middle of that
// query — the API's description says "No ORDER BY" for exactly that reason, so
// say so before the save rather than after a 400.
const ORDER_BY = /\border\s+by\b/i

/**
 * The project's Jira card. `connectionId` is `''` for "None", which is what a
 * Select item needs a value to be; `projectKeys` stays the raw text typed
 * (the card parses it on submit and shows the parse as it goes) so that a
 * half-typed key is never rewritten under the caret.
 *
 * Messages are translation keys, resolved where shown.
 */
export const projectJiraFormSchema = z.object({
  connectionId: z.string(),
  projectKeys: z
    .string()
    .refine((text) => parseProjectKeys(text).every(isProjectKey), {
      message: 'jira.errors.projectKeyInvalid',
    })
    .refine((text) => parseProjectKeys(text).length <= MAX_PROJECT_KEYS, {
      message: 'jira.errors.projectKeysTooMany',
    }),
  defaultJql: z
    .string()
    .max(2000, { message: 'jira.errors.jqlTooLong' })
    .refine((text) => !ORDER_BY.test(text), { message: 'jira.errors.jqlOrderBy' }),
  agentChanges: z.boolean(),
  // The server's own limit: the text goes into every turn's prompt.
  agentInstructions: z.string().max(4000, { message: 'jira.errors.instructionsTooLong' }),
})
export type ProjectJiraFormValues = z.infer<typeof projectJiraFormSchema>
