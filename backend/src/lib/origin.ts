// Whether a request's `Origin` belongs to the host it was addressed to: which
// host to trust (`X-Forwarded-Host`, then `Host`) and the comparison itself.
// Extracted unchanged from features/editor/proxy.ts, which is the code-server
// proxy's CSRF check; the hub's relay needs the same rule for the same reason
// and cannot import a module that pulls in the node environment.
//
// Imports nothing of ours, and must keep it that way —
// tests/foundation-imports.test.ts fails if it reaches `@/env`.

/**
 * First `X-Forwarded-Host` value if present, else `Host` — the "effective
 * host" this proxy's own origin check compares an `Origin` against, and also
 * what it hands upstream as `X-Forwarded-Host` so code-server's own check
 * (`Forwarded host=` -> `X-Forwarded-Host` -> `Host`) agrees with it. Vite's
 * dev proxy sets this header from the browser's real `Host` on both the HTTP
 * and WS legs (see frontend/vite.config.ts); nginx in production forwards
 * `Host` unchanged, so `Host` itself is exactly as good a fallback.
 */
export function effectiveHost(headers: Headers): string {
  const forwarded = headers.get('x-forwarded-host')
  const first = forwarded?.split(',')[0]?.trim()
  return first || headers.get('host') || ''
}

/**
 * No `Origin` header at all is not a mismatch: an ordinary top-level
 * navigation (the iframe's own `GET` for the workbench HTML, or for a static
 * asset it references) never carries one, and this is only ever called for a
 * WS upgrade or a non-GET/HEAD request in the first place — see
 * `requiresOriginCheck` below. Ports are compared exactly, never normalized
 * against a scheme's default port: the design's own "compared STRICTLY".
 */
export function originAllowed(headers: Headers, effHost: string): boolean {
  const origin = headers.get('origin')
  if (!origin) return true
  try {
    return new URL(origin).host.toLowerCase() === effHost.toLowerCase()
  } catch {
    // Not a parseable URL at all — never something a real browser sends.
    return false
  }
}

/** Design doc's own "Enforce on every WS upgrade and every non-GET/HEAD
 * request" — an ordinary GET/HEAD (the workbench page, its static assets)
 * is exempt, since those are exactly the requests a same-origin iframe
 * navigation legitimately makes with no `Origin` header at all. */
export function requiresOriginCheck(method: string, isUpgrade: boolean): boolean {
  return isUpgrade || (method !== 'GET' && method !== 'HEAD')
}

export function isWebSocketUpgrade(headers: Headers): boolean {
  const upgrade = headers.get('upgrade')?.toLowerCase()
  const connection = headers.get('connection')?.toLowerCase() ?? ''
  return upgrade === 'websocket' && connection.includes('upgrade')
}
