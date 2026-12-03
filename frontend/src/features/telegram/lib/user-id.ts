/**
 * A Telegram user id typed into the add form, or `null` when it is not a
 * positive whole number the API will take. The backend caps ids at
 * `Number.MAX_SAFE_INTEGER` (a larger one would lose digits on the way
 * through JSON), so the same cap is enforced here instead of sending a value
 * that is bound to bounce.
 */
export function parseTelegramUserId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null
  const id = Number(raw)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}
