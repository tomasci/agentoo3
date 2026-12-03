// The settings endpoint answers `{ error: <code> }` for the failures an
// operator can do something about. These codes are the contract
// (backend/src/features/telegram/routes.ts); everything else falls through to
// the server's own message.
const SETTINGS_ERROR_KEYS: Record<string, string> = {
  invalid_token: 'telegram.errors.invalidToken',
  telegram_unreachable: 'telegram.errors.telegramUnreachable',
  token_required: 'telegram.errors.tokenRequired',
  invalid_public_url: 'telegram.errors.invalidPublicUrl',
}

/** The `error` code of an API failure's JSON body, if it has one. */
export function apiErrorCode(error: unknown): string | null {
  const data = (error as { response?: { data?: unknown } } | null | undefined)?.response?.data
  if (data && typeof data === 'object') {
    const code = (data as { error?: unknown }).error
    if (typeof code === 'string') return code
  }
  return null
}

/** The translation key for a settings failure we have friendly words for. */
export function settingsErrorKey(error: unknown): string | null {
  const code = apiErrorCode(error)
  return code === null ? null : (SETTINGS_ERROR_KEYS[code] ?? null)
}
