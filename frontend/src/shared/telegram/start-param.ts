// The deep-link format the Telegram bot generates for `t.me/<bot>?startapp=…`
// (and mirrors in initData's `start_param`). Fixed on purpose: this is parsed
// from a URL anyone can edit, so anything that is not exactly one of the two
// shapes below is ignored rather than guessed at.
//
//   s_<sessionUuid>  ->  a session's page
//   p_<projectUuid>  ->  a project's sessions list
//
// Telegram caps a start parameter at 64 characters and a UUID alone is 36, so
// a session link cannot also carry its project (`s_<project>_<session>` was 75
// characters): the project is looked up from the session instead, by the hook
// that consumes this (use-telegram-mini-app.ts).
const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
const SESSION_PARAM = new RegExp(`^s_(${UUID})$`)
const PROJECT_PARAM = new RegExp(`^p_(${UUID})$`)

/**
 * What a start parameter points at. A session is not yet a route: its page
 * lives under its project, which the parameter does not say.
 */
export type StartParamTarget =
  | { kind: 'session'; sessionId: string }
  | { kind: 'project'; projectId: string }

/**
 * Maps a Telegram start parameter to what it names, or `null` when it is not
 * one of the two formats above. Pure: resolving a session to its project is a
 * request, and stays with the caller.
 *
 * Ids are lower-cased: the API only ever emits lower-case UUIDs and the
 * project layout finds its project by strict string equality, so an
 * upper-case id that passed validation would still land on "project not
 * found".
 */
export function routeForStartParam(param: string): StartParamTarget | null {
  const sessionId = SESSION_PARAM.exec(param)?.[1]
  if (sessionId) return { kind: 'session', sessionId: sessionId.toLowerCase() }

  const projectId = PROJECT_PARAM.exec(param)?.[1]
  if (projectId) return { kind: 'project', projectId: projectId.toLowerCase() }

  return null
}
