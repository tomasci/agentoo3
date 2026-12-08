import { Code, CopyButton } from '@/shared/components'

/** A command the reader is meant to copy into a terminal on the server. */
export function TerminalCommand({ command }: { command: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Code wrap>{command}</Code>
      <CopyButton value={command} compact />
    </div>
  )
}
