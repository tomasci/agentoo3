import { CheckIcon, CopyIcon } from 'lucide-react'
import { type KeyboardEvent, type MouseEvent, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { logger } from '@/shared/lib/logger'
import { cn } from '@/shared/lib/utils'
import { Button } from '@/shared/ui/button'

/**
 * Copy to clipboard, with a fallback, and a `copied` flag that holds for 1.5s
 * after each success.
 *
 * navigator.clipboard is unavailable on a plain-HTTP origin outside localhost —
 * which is exactly how this app is served over the tailnet — so the legacy
 * execCommand path is the one that will usually run, not a curiosity.
 *
 * `value` may be a function so a caller whose text is expensive to build (a
 * streaming log of thousands of lines) builds it on click instead of on every
 * render.
 */
function useCopyToClipboard(value: string | (() => string)) {
  const [copied, setCopied] = useState(false)
  // The pending "flip back to copy" timeout, so a second click within 1.5s of
  // the first doesn't get its own "copied" state cut short by the first
  // click's timer.
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => clearTimeout(resetTimer.current), [])

  const copy = async () => {
    const text = typeof value === 'function' ? value() : value
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else {
        const el = document.createElement('textarea')
        el.value = text
        el.setAttribute('readonly', '')
        el.style.position = 'fixed'
        el.style.opacity = '0'
        document.body.appendChild(el)
        el.select()
        let copiedOk: boolean
        try {
          copiedOk = document.execCommand('copy')
        } finally {
          // Must run whether execCommand throws or returns normally, or the
          // hidden textarea leaks into <body> on every failed click.
          document.body.removeChild(el)
        }
        // execCommand signals failure by returning false, not by throwing.
        if (!copiedOk) throw new Error('execCommand(copy) reported failure')
      }
      clearTimeout(resetTimer.current)
      setCopied(true)
      resetTimer.current = setTimeout(() => setCopied(false), 1500)
    } catch (error) {
      logger.warn('Copy failed; select the text manually', error)
    }
  }

  return { copied, copy }
}

/**
 * `compact` swaps the labelled outline button for an icon-only ghost one —
 * the transcript puts one of these next to every message's timestamp, where
 * a text label would compete with the content it sits beside. It carries no
 * visible text of its own, so the copy/copied state has to live in
 * `aria-label`/`title` instead of the button's rendered text.
 */
export function CopyButton({
  value,
  label,
  compact = false,
}: {
  value: string
  label?: string
  compact?: boolean
}) {
  const { t } = useTranslation()
  const { copied, copy } = useCopyToClipboard(value)

  const text = copied ? t('common.copied') : t('common.copy')

  if (compact) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="text-muted-foreground"
        aria-label={text}
        title={text}
        onClick={() => void copy()}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </Button>
    )
  }

  return (
    <Button type="button" variant="outline" size="sm" onClick={() => void copy()}>
      {copied ? <CheckIcon /> : <CopyIcon />}
      {copied ? t('common.copied') : (label ?? t('common.copy'))}
    </Button>
  )
}

/**
 * The small icon every code area carries, so whatever is shown in monospace
 * can be taken away without drag-selecting it.
 *
 * Two placements, because the two kinds of code area differ in what the icon
 * can sit on:
 *
 * - `corner` (default) floats over the top-right of a block — a `<pre>`, a log
 *   pane — so the caller wraps the block in a `relative` box and leaves room
 *   on the right for it. It is a sibling of the scroll box, not inside it,
 *   so it stays put while the content scrolls underneath; its own `bg-muted`
 *   is what keeps that content from showing through it.
 * - `inline` sits inside an inline code pill, after the text, sized to the
 *   line so it does not push the surrounding prose apart. The `after:`
 *   inset gives it a finger-sized hit area without taking up that room.
 *
 * Named "Copy code" rather than the message-level button's "Copy": a reply
 * that quotes code carries both, and a screen reader has to tell them apart.
 *
 * The click is kept to itself — no default, no propagation — because inline
 * code can sit inside a link (`[`x`](url)`), a clickable table row or a
 * React Flow node, none of which should act on a click meant for the icon.
 * Enter and Space are kept to it too: an idea block's text is a hand-rolled
 * `role="button"` whose own keydown handler would otherwise see them first,
 * cancel them, and open the block's editor instead of copying.
 */
export function CodeCopyButton({
  value,
  placement = 'corner',
  className,
}: {
  value: string | (() => string)
  placement?: 'corner' | 'inline'
  className?: string
}) {
  const { t } = useTranslation()
  const { copied, copy } = useCopyToClipboard(value)
  const text = copied ? t('common.copied') : t('common.copyCode')
  const iconSize = placement === 'corner' ? 'size-3.5' : 'size-3'

  const onClick = (event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    void copy()
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Enter' || event.key === ' ') event.stopPropagation()
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      data-slot="code-copy"
      aria-label={text}
      title={text}
      onClick={onClick}
      onKeyDown={onKeyDown}
      className={cn(
        'text-muted-foreground hover:text-foreground',
        placement === 'corner'
          ? 'size-6 rounded-md bg-muted hover:bg-background dark:hover:bg-background'
          : 'relative ml-1 size-4 rounded-sm align-middle after:absolute after:-inset-1.5 hover:bg-foreground/10 dark:hover:bg-foreground/10',
        className,
      )}
    >
      {copied ? <CheckIcon className={iconSize} /> : <CopyIcon className={iconSize} />}
    </Button>
  )
}
