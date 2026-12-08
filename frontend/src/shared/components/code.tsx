import type { ReactNode } from 'react'
import { nodeText } from '@/shared/lib/node-text'
import { cn } from '@/shared/lib/utils'
import { CodeCopyButton } from './copy-button'

interface CodeProps {
  children: string
  block?: boolean
  wrap?: boolean
  /**
   * What the copy icon puts on the clipboard when that should differ from
   * what is shown — a result clamped for display, a short sha whose full
   * form is what git wants.
   */
  copyValue?: string
  /**
   * Off where a copy icon would be noise or a duplicate: a placeholder like
   * `—`, a label that only borrows the monospace look, or a block that
   * already has a labelled copy button of its own right beside it.
   */
  copyable?: boolean
}

/**
 * `<code>` for an inline token, `<pre><code>` for a multi-line block. No
 * shadcn primitive covers this, so it's Tailwind's default mono stack plus
 * the semantic `muted`/`border` tokens rather than a one-off colour.
 *
 * Every one carries a copy icon unless told otherwise — see `CodeCopyButton`
 * for where it sits in each shape.
 */
export function Code({
  children,
  block = false,
  wrap = false,
  copyValue,
  copyable = true,
}: CodeProps) {
  // `nodeText` rather than `children` as-is: `Trans` clones a `<Code>` with
  // whatever children its translation supplies, which need not be one string.
  const value = copyValue ?? nodeText(children)
  const withCopy = copyable && value !== ''

  if (block) {
    const pre = (
      <pre
        className={cn(
          'max-h-[30rem] overflow-x-auto rounded-md border bg-muted p-3 font-mono text-sm leading-relaxed',
          withCopy && 'pr-10',
          wrap && 'whitespace-pre-wrap break-words',
        )}
      >
        <code>{children}</code>
      </pre>
    )
    if (!withCopy) return pre

    // `min-w-0` because this box, not the `<pre>`, is now what a flex or grid
    // parent sizes: a scroll container gets a zero automatic minimum there
    // for free, a plain wrapper does not, and without it an unwrapped long
    // line would widen the parent instead of scrolling inside the block.
    return (
      <div className="relative min-w-0">
        {pre}
        <CodeCopyButton value={value} className="absolute top-2 right-2" />
      </div>
    )
  }

  return (
    <code
      className={cn(
        'rounded border bg-muted px-1.5 py-0.5 font-mono text-sm',
        withCopy && 'pr-0.5',
        wrap && 'whitespace-pre-wrap break-words',
      )}
    >
      {withCopy ? <InlineCodeWithCopy value={value}>{children}</InlineCodeWithCopy> : children}
    </code>
  )
}

/**
 * Inline code's text followed by its copy icon, with the icon kept on the
 * same line as the text's last character.
 *
 * Browsers allow a line break before any inline-block, whatever precedes it,
 * so in a narrow column the icon would drop to the next line on its own, cut
 * off from the token it copies. `nowrap` on the last character plus the icon
 * removes that one break; the token can still wrap anywhere before it, and
 * when it cannot fit at all the whole pill moves down instead.
 *
 * Only a plain-string child can be split; anything else (rare — `Trans`
 * handing over several pieces) keeps the old, unglued placement.
 */
export function InlineCodeWithCopy({ value, children }: { value: string; children: ReactNode }) {
  const icon = <CodeCopyButton value={value} placement="inline" />
  if (typeof children !== 'string') {
    return (
      <>
        {children}
        {icon}
      </>
    )
  }
  // The last code point, not the last UTF-16 unit, so an emoji or other
  // astral character is never split in half.
  const last = children.match(/.$/su)?.[0] ?? ''
  return (
    <>
      {children.slice(0, children.length - last.length)}
      <span className="whitespace-nowrap">
        {last}
        {icon}
      </span>
    </>
  )
}
