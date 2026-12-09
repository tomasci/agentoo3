/** The HTTP status behind a failed request, whichever way it arrived: the
 * generated client's `ResponseError` carries it as `status`, an axios error
 * (what a test double throws) as `response.status`. `undefined` for a network
 * failure, where there never was a response. */
export function errorStatus(error: unknown): number | undefined {
  const e = error as { status?: unknown; response?: { status?: unknown } } | null | undefined
  const status = e?.status ?? e?.response?.status
  return typeof status === 'number' ? status : undefined
}

/** How the picker (and a preview) should talk about a failed Jira call. The
 * four causes the API documents each need a different next step, so they are
 * told apart here once instead of in every component that shows one. */
export type JiraFailureKind = 'notConfigured' | 'rejected' | 'unreachable' | 'other'

export function jiraFailureKind(error: unknown): JiraFailureKind {
  switch (errorStatus(error)) {
    case 409:
      return 'notConfigured'
    case 502:
      return 'rejected'
    case 503:
      return 'unreachable'
    default:
      return 'other'
  }
}

/** The message the API itself put in a failed response (`{ error }`), or
 * `null` when there is none. Unlike `apiErrorMessage`, never falls back to the
 * thrown error's own text ("Request failed with status 502"), which is worse
 * than whatever fixed wording the caller has to offer instead. */
export function serverErrorMessage(error: unknown): string | null {
  const e = error as { data?: unknown; response?: { data?: unknown } } | null | undefined
  const body = e?.response?.data ?? e?.data
  if (body && typeof body === 'object') {
    const message = (body as { error?: unknown }).error
    if (typeof message === 'string' && message !== '') return message
  }
  return null
}
