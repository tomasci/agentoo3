import { type ComponentProps, createContext, useContext } from 'react'
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import { nodeText } from '@/shared/lib/node-text'
import { cn } from '@/shared/lib/utils'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/shared/ui/table'
import { InlineCodeWithCopy } from './code'
import { CodeCopyButton } from './copy-button'

/**
 * react-markdown renders inline code and a fenced block's body through the
 * same `code` override and gives it nothing to tell them apart by — a fence
 * without a language has no class either — so `MarkdownPre` says so through
 * context instead.
 */
const InsideFence = createContext(false)

/**
 * Inline code, and the body of a fenced block. Only the inline kind gets the
 * pill and its own copy icon; inside a fence, `MarkdownPre` resets the pill's
 * classes (the same cascade trick the old CSS module used) and owns the icon.
 */
function MarkdownCode({
  children,
  node: _node,
  className,
  ...props
}: ComponentProps<'code'> & ExtraProps) {
  const inFence = useContext(InsideFence)
  const value = inFence ? '' : nodeText(children)
  return (
    <code
      {...props}
      className={cn(
        'rounded border bg-muted px-1.5 py-0.5 font-mono text-sm',
        value && 'pr-0.5',
        className,
      )}
    >
      {value ? <InlineCodeWithCopy value={value}>{children}</InlineCodeWithCopy> : children}
    </code>
  )
}

/**
 * A fenced block, with its copy icon in the corner. The icon is a sibling of
 * the `<pre>`, not inside it, so it stays put while a long block scrolls —
 * which also means the block's margin moves to the wrapper, the element the
 * root's `[&>*:last-child]:mb-0` actually sees.
 *
 * mdast-util-to-hast ends every fence's text with a newline the source never
 * had; it is dropped from what gets copied, so pasting a one-line command
 * into a terminal does not also run it.
 */
function MarkdownPre({
  children,
  node: _node,
  className,
  ...props
}: ComponentProps<'pre'> & ExtraProps) {
  const value = nodeText(children).replace(/\n$/, '')
  return (
    <div className="relative mb-3 min-w-0">
      <pre
        {...props}
        className={cn(
          'max-h-[30rem] overflow-x-auto rounded-md border bg-muted p-3 font-mono text-sm leading-relaxed [&_code]:border-0 [&_code]:bg-transparent [&_code]:p-0',
          value && 'pr-10',
          className,
        )}
      >
        <InsideFence.Provider value={true}>{children}</InsideFence.Provider>
      </pre>
      {value && <CodeCopyButton value={value} className="absolute top-2 right-2" />}
    </div>
  )
}

/**
 * One `components` map, hand-written rather than pulled in from
 * @tailwindcss/typography — that plugin styles a `.prose` wrapper globally,
 * which is at odds with "shadcn semantic colours only, no new CSS": every
 * element here is styled with Tailwind utilities instead, and the GFM table
 * goes through `ui/table` so it looks like every other table in the app.
 *
 * `node` is react-markdown's mdast node, not a DOM attribute — spreading it
 * through renders node="[object Object]" on the tag, so every override
 * destructures and drops it.
 */
const components: Components = {
  // External to the app, and a transcript should not be able to navigate the
  // session away from itself.
  a: ({ children, node: _node, className, ...props }) => (
    <a
      {...props}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        'font-medium text-primary underline underline-offset-4 hover:no-underline',
        className,
      )}
    >
      {children}
    </a>
  ),
  h1: ({ children, node: _node, className, ...props }) => (
    <h1 {...props} className={cn('text-xl font-semibold', className)}>
      {children}
    </h1>
  ),
  h2: ({ children, node: _node, className, ...props }) => (
    <h2 {...props} className={cn('text-lg font-semibold', className)}>
      {children}
    </h2>
  ),
  h3: ({ children, node: _node, className, ...props }) => (
    <h3 {...props} className={cn('text-base font-semibold', className)}>
      {children}
    </h3>
  ),
  h4: ({ children, node: _node, className, ...props }) => (
    <h4 {...props} className={cn('text-base font-semibold', className)}>
      {children}
    </h4>
  ),
  h5: ({ children, node: _node, className, ...props }) => (
    <h5 {...props} className={cn('text-base font-semibold', className)}>
      {children}
    </h5>
  ),
  h6: ({ children, node: _node, className, ...props }) => (
    <h6 {...props} className={cn('text-base font-semibold', className)}>
      {children}
    </h6>
  ),
  p: ({ children, node: _node, className, ...props }) => (
    <p {...props} className={cn('mb-3 leading-relaxed', className)}>
      {children}
    </p>
  ),
  ul: ({ children, node: _node, className, ...props }) => (
    <ul {...props} className={cn('mb-3 list-disc pl-5', className)}>
      {children}
    </ul>
  ),
  ol: ({ children, node: _node, className, ...props }) => (
    <ol {...props} className={cn('mb-3 list-decimal pl-5', className)}>
      {children}
    </ol>
  ),
  li: ({ children, node: _node, className, ...props }) => (
    <li {...props} className={cn('my-0.5', className)}>
      {children}
    </li>
  ),
  blockquote: ({ children, node: _node, className, ...props }) => (
    <blockquote
      {...props}
      className={cn('mb-3 border-l-2 border-border pl-3 text-muted-foreground', className)}
    >
      {children}
    </blockquote>
  ),
  hr: ({ node: _node, className, ...props }) => (
    <hr {...props} className={cn('my-5 border-border', className)} />
  ),
  code: MarkdownCode,
  pre: MarkdownPre,
  // Wrap wide tables rather than letting them push the page sideways, and
  // route the rest of the GFM table through the same parts every other table
  // in the app uses. `wrap-break-word` resets the root's inherited
  // `wrap-anywhere`: GFM's auto table layout sizes each column to its
  // content, and `overflow-wrap: anywhere` would shrink every column's
  // min-content down to one character, breaking words mid-letter instead of
  // just letting this wrapper's own `overflow-x-auto` take the overflow.
  // `break-word` still breaks an over-long token at the cell edge, just
  // without changing how the columns size themselves.
  table: ({ children, node: _node, ...props }) => (
    <div className="mb-3 overflow-x-auto wrap-break-word">
      <Table {...props}>{children}</Table>
    </div>
  ),
  thead: ({ children, node: _node, ...props }) => <TableHeader {...props}>{children}</TableHeader>,
  tbody: ({ children, node: _node, ...props }) => <TableBody {...props}>{children}</TableBody>,
  tr: ({ children, node: _node, ...props }) => <TableRow {...props}>{children}</TableRow>,
  th: ({ children, node: _node, className, ...props }) => (
    <TableHead {...props} className={cn('whitespace-normal', className)}>
      {children}
    </TableHead>
  ),
  td: ({ children, node: _node, className, ...props }) => (
    <TableCell {...props} className={cn('whitespace-normal', className)}>
      {children}
    </TableCell>
  ),
  img: ({ node: _node, className, ...props }) => (
    // biome-ignore lint/a11y/useAltText: `alt` comes through `...props` from the markdown source (`![alt](src)`); this only adds layout classes.
    <img {...props} className={cn('h-auto max-w-full rounded-md', className)} />
  ),
}

/**
 * Agent output is markdown — headings, tables, fenced code — and was being
 * shown as plain text, so a reply came out as a wall of `#` and `|`.
 *
 * react-markdown does not render raw HTML unless a plugin is added to allow
 * it, which is the property that matters here: the text comes from a model
 * and from files in the repository, so it is not something to hand to
 * `innerHTML`. remark-gfm adds the parts of GitHub's dialect that actually
 * show up in this output — tables above all, plus task lists and
 * strikethrough.
 *
 * `breaks` turns on remark-breaks, which treats a single newline as a `<br>`
 * instead of folding it into the paragraph the way CommonMark does. Off by
 * default — an agent's reply is prose, and a model that wants a line break
 * already writes a blank line. On, it is for the composer's own prompts: its
 * live preview shows one Enter as one line, so without this a multi-line
 * prompt would silently collapse into a single paragraph once sent.
 */
export function Markdown({
  children,
  compact = false,
  breaks = false,
}: {
  children: string
  compact?: boolean
  breaks?: boolean
}) {
  return (
    <div
      className={cn(
        // Model output can carry a long unbroken token — a URL, a path, a
        // hash — with no break opportunity of its own; `wrap-anywhere`
        // inherits into every element below (headings, list items, links,
        // blockquotes, inline code) and, unlike `break-word`, also lowers
        // their min-content size, which is what actually lets them shrink
        // inside a flex/grid item instead of pushing it wider.
        'wrap-anywhere [&>*:first-child]:mt-0 [&>*:last-child]:mb-0',
        compact ? 'text-sm' : 'text-base',
      )}
    >
      <ReactMarkdown
        remarkPlugins={breaks ? [remarkGfm, remarkBreaks] : [remarkGfm]}
        components={components}
      >
        {children}
      </ReactMarkdown>
    </div>
  )
}
