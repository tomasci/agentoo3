import { OctagonXIcon } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Code, DefinitionList } from '@/shared/components'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Button } from '@/shared/ui/button'
import type { ToolResult } from '../lib/transcript'

/**
 * How a tool call's arguments and its result read, wherever one is opened —
 * a transcript row (transcript.tsx) or a work block's trace (work-block.tsx).
 */

/** How much of a tool result to show before asking for a click. A Bash call
 * can return megabytes; showing none of it was the bug this fixes, but
 * showing all of it inline would trade one unreadable row for another. */
export const RESULT_CLAMP = 4000

export function ToolResultView({ result }: { result: ToolResult }) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const long = result.text.length > RESULT_CLAMP
  const shown = expanded || !long ? result.text : `${result.text.slice(0, RESULT_CLAMP)}…`

  const body = (
    <>
      {/* The whole result, not the clamped preview with its `…`. */}
      <Code block wrap copyValue={result.text}>
        {shown}
      </Code>
      {long && (
        <Button variant="ghost" size="sm" onClick={() => setExpanded((v) => !v)}>
          {expanded ? t('sessions.transcript.showLess') : t('sessions.transcript.showMore')}
        </Button>
      )}
    </>
  )

  // is_error is the one channel a reader cannot afford to miss, so it borrows
  // Alert's destructive variant rather than the plain, unannounced result
  // block below.
  if (result.isError) {
    return (
      <Alert variant="destructive">
        <OctagonXIcon />
        <AlertDescription>{body}</AlertDescription>
      </Alert>
    )
  }

  return (
    <div className="grid grid-cols-1 gap-1">
      <span className="text-[0.6875rem] text-muted-foreground uppercase tracking-wide">
        {t('sessions.transcript.result')}
      </span>
      {body}
    </div>
  )
}

/**
 * A tool's arguments.
 *
 * Most are one or two short fields, and a JSON dump of `{"command": "..."}`
 * hides the one line anybody wants behind punctuation and escaping. Long string
 * values are shown as themselves; anything else falls back to formatted JSON.
 */
export function ToolInput({ input }: { input: unknown }) {
  const { t } = useTranslation()
  if (input === null || input === undefined) return null

  if (typeof input === 'object' && !Array.isArray(input)) {
    const entries = Object.entries(input as Record<string, unknown>)
    if (entries.length > 0) {
      return (
        <DefinitionList
          layout="stacked"
          items={entries.map(([key, value]) => ({
            id: key,
            term: key,
            description: (
              <Code block wrap>
                {typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
              </Code>
            ),
          }))}
        />
      )
    }
    // A tool like ListAgents takes nothing: `JSON.stringify({}, null, 2)`
    // printed a bare `{}`, which reads as a broken call rather than one that
    // genuinely has no arguments.
    return (
      <p className="m-0 text-xs text-muted-foreground italic">
        {t('sessions.transcript.noArguments')}
      </p>
    )
  }

  return (
    <Code block wrap>
      {JSON.stringify(input, null, 2)}
    </Code>
  )
}
