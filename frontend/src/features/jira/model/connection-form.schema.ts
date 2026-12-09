import { z } from 'zod'

// The shapes the API takes for a connection (backend's features/jira/schema.ts:
// baseUrl 1-500, email 3-320, name 1-100, apiToken 1-4000, all trimmed). Checked
// here only far enough to say what is wrong before a round trip: whether the
// site exists and the token works is Jira's to say, and the server's answer to
// that is shown as it comes (a 400 for a refused token, a 503 for an
// unreachable site).
//
// Messages are translation keys, not display text, so each is resolved with
// `t()` where it is shown — the same convention `git-identity-form.schema.ts`
// uses.

// Same deliberately loose shape the git identity form accepts: `local@domain`,
// no whitespace, no angle brackets, no second `@`.
const EMAIL_SHAPE = /^[^\s<>@]+@[^\s<>@]+$/

const baseUrl = z
  .string()
  .trim()
  .min(1, { message: 'jira.errors.baseUrlRequired' })
  .max(500, { message: 'jira.errors.baseUrlTooLong' })

const email = z
  .string()
  .trim()
  .min(3, { message: 'jira.errors.emailRequired' })
  .max(320, { message: 'jira.errors.emailTooLong' })
  .refine((v) => EMAIL_SHAPE.test(v), { message: 'jira.errors.emailInvalid' })

const apiToken = z
  .string()
  .trim()
  .min(1, { message: 'jira.errors.tokenRequired' })
  .max(4000, { message: 'jira.errors.tokenTooLong' })

/** The add form. A blank name is allowed — the server then names the
 * connection after the site. */
export const createConnectionFormSchema = z.object({
  name: z.string().trim().max(100, { message: 'jira.errors.nameTooLong' }),
  baseUrl,
  email,
  apiToken,
})
export type CreateConnectionFormValues = z.infer<typeof createConnectionFormSchema>

/** The edit dialog: everything except the token, which has its own dialog so
 * that the stored one is never part of a form. A name is required here — an
 * edit can rename a connection, not blank it. */
export const editConnectionFormSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, { message: 'jira.errors.nameRequired' })
    .max(100, { message: 'jira.errors.nameTooLong' }),
  baseUrl,
  email,
})
export type EditConnectionFormValues = z.infer<typeof editConnectionFormSchema>

export const replaceTokenFormSchema = z.object({ apiToken })
export type ReplaceTokenFormValues = z.infer<typeof replaceTokenFormSchema>
