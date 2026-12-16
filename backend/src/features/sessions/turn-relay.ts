// What changed for the agents while a turn was already running.
//
// Files and Jira tasks belong to the session the moment they are attached —
// not to the next message — so they can arrive in the middle of a turn, and so
// can a message the operator sends to the running turn. The lead agent gets
// that message itself (see turn-input.ts), but nobody tells it a file arrived,
// and a subagent working on a delegated task hears about neither: it only ever
// sees its own conversation.
//
// This is how they hear. Hooks run in the worker process for every agent in
// the turn — the lead agent and every subagent, told apart by `agent_id` — and
// a PostToolUse hook's `additionalContext` lands in the conversation of the
// agent whose tool call fired it, read on its next model request. So after any
// tool call, an agent is told what it has not been told yet:
//   - files added to the session during the turn (the same announcement a
//     turn's first prompt carries for files it has not mentioned before);
//   - files removed from the session that it knew about;
//   - (subagents only) messages the operator sent the lead agent meanwhile.
// SubagentStart does the same for a subagent the moment it starts.
//
// Nothing here can fail a turn: a hook that cannot read the files says nothing,
// and the next tool call tries again.

import type {
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  HookInput,
} from '@anthropic-ai/claude-agent-sdk'
import { announcementFor, type ManifestFile } from '@/features/attachments/manifest'
import { jiraLabel, oneLine } from '@/features/attachments/origin'
import { logger } from '@/lib/logger'

/** One ready, not-deleted file of the session, as the relay needs it. */
export interface RelayFile {
  file: ManifestFile
  /** Null until some turn has told the lead agent about it. */
  announcedSeq: number | null
}

export interface TurnRelayDeps {
  sessionId: string
  /** Read only when there is something to say: building the path validates
   * the session id, which a turn with nothing to announce never needs. */
  uploadsDir: () => string
  /** The session's ready, not-deleted files right now. */
  loadFiles: () => Promise<RelayFile[]>
  /** Record that the lead agent has been told about these files, so the next
   * turn does not announce them again. */
  markAnnounced: (fileIds: string[]) => Promise<void>
}

/** Hook output is capped at 10,000 characters a string; past that the CLI
 * swaps the text for a file path the model is never asked to read. Kept
 * under it with room to spare. */
export const MAX_NOTICE_CHARS = 9_000

/** One relayed message's text, at most. The lead agent has the whole of it. */
const MAX_RELAY_CHARS = 3_000

const MAIN = 'main'

interface AgentView {
  /** Files added during this turn that this agent has been told about. */
  added: Set<string>
  /** Files this agent has been told were removed. */
  removed: Set<string>
  /** How many relayed messages this agent has been given. */
  relayed: number
}

export class TurnRelay {
  private readonly deps: TurnRelayDeps
  /** Ready at turn start: the lead agent knows these already. */
  private baseline = new Map<string, ManifestFile>()
  /** Every file this turn has seen, so a removed one can still be named. */
  private readonly known = new Map<string, ManifestFile>()
  /** Arrived mid-turn already announced: a copy the agent made itself (a Jira
   * task it opened or changed). Its own work product, not news to anyone. */
  private readonly agentMade = new Set<string>()
  /** Seen mid-turn without an announcement — the operator's — so a stamp this
   * relay writes later cannot make it look agent-made. */
  private readonly fromOperator = new Set<string>()
  private readonly views = new Map<string, AgentView>()
  private readonly relays: string[] = []
  /** Per-agent chain: parallel tool calls of one agent fire their hooks
   * together, and each must see what the one before it already said. */
  private readonly chains = new Map<string, Promise<unknown>>()
  /** A read of the files already under way. Parallel tool calls (several
   * subagents at once) fire their hooks together, and share it rather than
   * each asking the database; a file that lands after it started is seen by
   * the next tool call. No time-based cache: a file must not wait for one to
   * go stale. */
  private loading: Promise<RelayFile[]> | null = null

  constructor(deps: TurnRelayDeps) {
    this.deps = deps
    this.views.set(MAIN, {
      added: new Set(),
      removed: new Set(),
      relayed: Number.POSITIVE_INFINITY,
    })
  }

  /** The files the lead agent knows about as the turn starts. */
  start(files: RelayFile[]): void {
    this.baseline = new Map(files.map((f) => [f.file.id, f.file]))
    for (const f of files) this.known.set(f.file.id, f.file)
  }

  /** A message the operator sent to the running turn. The lead agent reads it
   * as its own message; every subagent is told at its next tool call. */
  relay(text: string): void {
    this.relays.push(text)
  }

  /**
   * The lead agent was told about these files another way: a message handed
   * into the turn named them (session-run.worker.ts), so no note repeats them
   * to it. They are the operator's, whatever their stamp says by the time this
   * relay first reads them — a stamp it did not write must not make them look
   * like the agent's own work — so subagents still hear of them.
   */
  toldLead(files: readonly ManifestFile[]): void {
    const lead = this.views.get(MAIN)
    for (const file of files) {
      this.known.set(file.id, file)
      if (!this.baseline.has(file.id) && !this.agentMade.has(file.id)) {
        this.fromOperator.add(file.id)
      }
      lead?.added.add(file.id)
    }
  }

  hooks(): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
    const afterTool =
      (event: 'PostToolUse' | 'PostToolUseFailure'): HookCallback =>
      async (input) => {
        const text = await this.noticeFor(agentKeyOf(input))
        return text ? { hookSpecificOutput: { hookEventName: event, additionalContext: text } } : {}
      }
    const onSubagentStart: HookCallback = async (input) => {
      if (input.hook_event_name !== 'SubagentStart') return {}
      // Relayed messages from before it started are not its news: the lead
      // agent had them when it wrote this subagent's brief.
      this.views.set(input.agent_id, {
        added: new Set(),
        removed: new Set(),
        relayed: this.relays.length,
      })
      const text = await this.noticeFor(input.agent_id)
      return text
        ? { hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: text } }
        : {}
    }
    return {
      PostToolUse: [{ hooks: [afterTool('PostToolUse')], timeout: 15 }],
      PostToolUseFailure: [{ hooks: [afterTool('PostToolUseFailure')], timeout: 15 }],
      SubagentStart: [{ hooks: [onSubagentStart], timeout: 15 }],
    }
  }

  /** What `agent` has not been told yet, as one notice; '' for nothing. */
  noticeFor(agent: string): Promise<string> {
    const previous = this.chains.get(agent) ?? Promise.resolve()
    const next = previous.then(
      () => this.compose(agent),
      () => this.compose(agent),
    )
    this.chains.set(
      agent,
      next.catch(() => undefined),
    )
    return next.catch((error: unknown) => {
      logger.warn(
        `Session ${this.deps.sessionId}: could not tell ${agent} what changed mid-turn: ${String(error)}`,
      )
      return ''
    })
  }

  private async compose(agent: string): Promise<string> {
    let view = this.views.get(agent)
    if (!view) {
      // A subagent whose SubagentStart this relay never saw: treat it as new
      // from here on.
      view = { added: new Set(), removed: new Set(), relayed: this.relays.length }
      this.views.set(agent, view)
    }
    const files = await this.currentFiles()
    const present = new Map(files.map((f) => [f.file.id, f]))

    const added: ManifestFile[] = []
    for (const { file } of files) {
      if (this.baseline.has(file.id) || this.agentMade.has(file.id)) continue
      if (view.added.has(file.id)) continue
      added.push(file)
    }

    const removed: ManifestFile[] = []
    for (const [id, file] of this.known) {
      if (present.has(id) || view.removed.has(id)) continue
      // Only what this agent knew about: the turn's starting files, or one it
      // was told about since.
      if (!this.baseline.has(id) && !view.added.has(id)) continue
      removed.push(file)
    }

    const relayed = agent === MAIN ? [] : this.relays.slice(view.relayed)

    for (const file of added) view.added.add(file.id)
    for (const file of removed) view.removed.add(file.id)
    if (agent !== MAIN) view.relayed = this.relays.length

    if (agent === MAIN && added.length > 0) {
      const unannounced = added
        .filter((f) => present.get(f.id)?.announcedSeq === null)
        .map((f) => f.id)
      if (unannounced.length > 0) await this.deps.markAnnounced(unannounced)
    }

    if (added.length === 0 && removed.length === 0 && relayed.length === 0) return ''
    return composeNotice(this.deps.uploadsDir(), added, removed, relayed)
  }

  private async currentFiles(): Promise<RelayFile[]> {
    if (!this.loading) {
      this.loading = this.deps.loadFiles().finally(() => {
        this.loading = null
      })
    }
    const files = await this.loading
    for (const f of files) {
      const id = f.file.id
      this.known.set(id, f.file)
      if (this.baseline.has(id) || this.fromOperator.has(id) || this.agentMade.has(id)) continue
      if (f.announcedSeq === null) this.fromOperator.add(id)
      else this.agentMade.add(id)
    }
    return files
  }
}

function agentKeyOf(input: HookInput): string {
  return input.agent_id ?? MAIN
}

/** The notice an agent is given. Exported for the tests. */
export function composeNotice(
  uploadsDir: string,
  added: ManifestFile[],
  removed: ManifestFile[],
  relayed: string[],
): string {
  const parts: string[] = []
  if (added.length > 0) parts.push(announcementFor(uploadsDir, added).trimEnd())
  if (removed.length > 0) {
    parts.push(
      [
        `[attachments removed] The user removed ${removed.length === 1 ? 'this file' : 'these files'} from the session; ${removed.length === 1 ? 'it is' : 'they are'} no longer available:`,
        ...removed.map((f) => `- ${nameOf(f)}`),
      ].join('\n'),
    )
  }
  for (const text of relayed) {
    const body =
      text.length > MAX_RELAY_CHARS ? `${text.slice(0, MAX_RELAY_CHARS)}… [cut short]` : text
    parts.push(
      [
        '[message from the user] While you were working, the user sent this message to the lead agent:',
        '"""',
        body,
        '"""',
        'The lead agent has it too. If it changes what you are doing, adjust; otherwise carry on with your task.',
      ].join('\n'),
    )
  }
  const notice = parts.join('\n\n')
  return notice.length > MAX_NOTICE_CHARS
    ? `${notice.slice(0, MAX_NOTICE_CHARS)}\n… [cut short — ATTACHMENTS.md in ${uploadsDir} lists every file]`
    : notice
}

function nameOf(file: ManifestFile): string {
  return file.origin ? jiraLabel(file.origin) : oneLine(file.originalFilename, 200)
}
