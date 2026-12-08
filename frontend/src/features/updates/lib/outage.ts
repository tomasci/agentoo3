function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

/** The HTTP status of a failed request, or `null` when there was no response
 *  at all (the connection was refused, dropped or timed out). The generated
 *  client throws a `ResponseError` carrying `status`; the raw axios error it
 *  rethrows for a network failure carries neither. */
export function httpStatus(error: unknown): number | null {
  const e = record(error)
  if (!e) return null
  if (typeof e.status === 'number') return e.status
  const status = record(e.response)?.status
  return typeof status === 'number' ? status : null
}

/** The stable `code` of an API error body (`update_running`, …), if it has one. */
export function errorCode(error: unknown): string | null {
  const e = record(error)
  const body = record(e?.data) ?? record(record(e?.response)?.data)
  return typeof body?.code === 'string' ? body.code : null
}

/**
 * Whether a failed request looks like the server being gone rather than the
 * server answering "no": no response at all, or the 502/503/504 a proxy gives
 * for an upstream that is down. An update restarts the API, so for a while
 * this is the expected answer, not an error.
 */
export function isServerGone(error: unknown): boolean {
  const status = httpStatus(error)
  return status === null || status === 502 || status === 503 || status === 504
}

/** The `error` message of an API failure's JSON body, or `fallback`. */
export function errorMessage(error: unknown, fallback: string): string {
  const e = record(error)
  const body = record(e?.data) ?? record(record(e?.response)?.data)
  if (typeof body?.error === 'string' && body.error !== '') return body.error
  return error instanceof Error && error.message !== '' ? error.message : fallback
}
