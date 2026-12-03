import { ExternalLinkIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '@/shared/lib/utils'

interface TelegramLinkProps {
  href: string
  /** Optional only so it can stand as a `<Trans components>` element, which
   *  is cloned with the translated text as its children. */
  children?: ReactNode
  /** Adds the "opens elsewhere" arrow; for a link that is a call to action
   *  on its own, rather than a name inside a sentence. */
  icon?: boolean
}

/**
 * A link out to Telegram. Always a new tab: the page holds half-typed forms,
 * and `noopener` because the target is somebody else's page.
 */
export function TelegramLink({ href, children, icon = false }: TelegramLinkProps) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        'rounded-sm underline underline-offset-4 outline-none hover:text-primary focus-visible:ring-3 focus-visible:ring-ring/50',
        icon && 'inline-flex items-center gap-1',
      )}
    >
      {children}
      {icon && <ExternalLinkIcon aria-hidden="true" className="size-3.5 shrink-0" />}
    </a>
  )
}
