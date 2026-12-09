import { formatFullTime, formatTime } from '../lib/format'

/**
 * When a message arrived, quiet enough not to compete with it: short `HH:MM`
 * on the row, the full date on hover. Renders nothing for a message whose
 * `createdAt` is missing or unparsable rather than showing "Invalid Date".
 */
export function Timestamp({ createdAt, className }: { createdAt: string; className?: string }) {
  const time = formatTime(createdAt)
  if (!time) return null
  return (
    <span className={className} title={formatFullTime(createdAt) ?? undefined}>
      {time}
    </span>
  )
}
