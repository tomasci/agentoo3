// The Jira feature's service surface, as features/jira/routes.ts imports it. The
// work lives in three files, split by what each one talks to:
//
//   connections.ts       the global connections and the live check of a credential
//   project-settings.ts  a project's connection and scope, and callJira, the door
//                        every call made for a project goes through
//   issues.ts            listing, searching, viewing and attaching issues

export {
  createConnection,
  deleteConnection,
  listConnections,
  updateConnection,
  verifyConnection,
} from './connections'
export { attachIssueToSession, getProjectIssue, listProjectIssues } from './issues'
export { deleteProjectJira, getProjectJira, putProjectJira } from './project-settings'
