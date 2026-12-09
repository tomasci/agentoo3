import type { ReactNode } from 'react'

/** Where an Atlassian account makes the API token the connection needs. */
export const API_TOKENS_URL = 'https://id.atlassian.com/manage-profile/security/api-tokens'

/**
 * A link out of the app. Always a new tab — the page holds half-typed forms —
 * and `noopener` because the target is somebody else's page. `children` is
 * optional only so it can stand as a `<Trans components>` element, which is
 * cloned with the translated text.
 */
export function JiraExternalLink({ href, children }: { href: string; children?: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="rounded-sm underline underline-offset-4 outline-none hover:text-primary focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      {children}
    </a>
  )
}
