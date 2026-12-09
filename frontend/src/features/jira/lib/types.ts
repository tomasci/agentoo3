import type { ListProjectJiraIssuesStatus200IssuesStatusCategoryEnumKey } from '@/shared/api/generated/types/ListProjectJiraIssues'

export type JiraStatusCategory = ListProjectJiraIssuesStatus200IssuesStatusCategoryEnumKey

/**
 * What a stored task copy says about itself (`origin` on a session file and on
 * a message's file link). Declared structurally here rather than lifted from
 * one generated response: the same shape comes back from the files list, the
 * attach call and a message's `files`, as three separate generated types, and
 * this feature should not care which of them handed it one.
 */
export interface JiraOrigin {
  kind: 'jira'
  key: string
  summary: string
  status: string | null
  statusCategory: JiraStatusCategory
  issueType: string | null
  url: string
  issueUpdatedAt: string | null
  fetchedAt: string
}

/** The header of a task preview: the fields both a live issue and a stored
 * copy's origin carry. `assignee` is only known for a live issue — a stored
 * copy's origin does not record it. */
export interface JiraIssueHeader {
  key: string
  summary: string
  status: string | null
  statusCategory: JiraStatusCategory
  issueType: string | null
  assignee?: string | null
  url: string
}
