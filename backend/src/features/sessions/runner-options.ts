import { join, resolve, sep } from 'node:path'
import type {
  HookCallback,
  HookCallbackMatcher,
  HookEvent,
  HookJSONOutput,
  Options,
} from '@anthropic-ai/claude-agent-sdk'
import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from '@anthropic-ai/claude-agent-sdk'
import type { sessions } from '@/db/schema'
import { apiBaseUrl, env } from '@/env'
import { attachmentsSystemPromptBlock } from '@/features/attachments/manifest'
import { sessionAttachmentsSummary } from '@/features/attachments/service'
import { ensureSessionUploads } from '@/features/attachments/storage'
import { composeEnvFor } from '@/features/docker/compose-env'
import {
  JIRA_MCP_SERVER,
  JIRA_READ_TOOLS,
  jiraMcpServer,
  jiraPromptBlock,
  sessionJira,
} from '@/features/jira/agent-prompt'
import { syncProjectPlugin } from '@/features/library/service'
import type { TurnMode } from '@/features/sessions/schema'
import { keyPathFor } from '@/features/ssh-keys/service'
import { withoutAppCredentials } from '@/lib/child-env'
import { configureRepoSsh, isGitRepo } from '@/lib/git'
import { logger } from '@/lib/logger'
import { projectPlugin, projectRepo } from '@/lib/paths'
import { gitSshCommand, keyProblem } from '@/lib/ssh'
import { getAgent, listAgents, subagents } from '@/library/index'
import { skillMcpServers } from '@/library/mcp'
import {
  composeOrchestratorPrompt,
  delegationEnv,
  type Specialist,
} from '@/library/orchestrator-prompt'
import { PLUGIN_NAME } from '@/queue/plugin-manifest'

/** Deterministic ceiling on delegation, paired with the prompt-level guidance. */
const MAX_SPAWN_DEPTH = 2
const MAX_CONCURRENT_SUBAGENTS = 3

/** The delegation tools across SDK versions. Same predicate as titles.ts's `isSpawn`. */
const isDelegationTool = (name: string) => name === 'Agent' || name === 'Task'

/**
 * Force delegation into the foreground, and restrict it to this project's
 * roster — both by a `PreToolUse` hook rather than by asking.
 *
 * The Agent tool defaults `run_in_background` to true. A per-turn process has
 * nowhere to host a task left running that way: the SDK closes the query
 * stream and the CLI child process exits the moment the orchestrator's turn
 * ends, SIGKILLing anything still backgrounded — which is what produced the
 * "another crash" reports this fix responds to, none of which were crashes.
 * `updatedInput` flips the flag before the tool runs; fan-out is unaffected,
 * several `Agent` calls in one assistant message still run concurrently, only
 * the turn now blocks until they are all done. `session-run.worker.ts` carries
 * a safety net for the case a task somehow still outlives the turn regardless.
 *
 * The roster check is the same argument applied to who may be addressed:
 * `rosterInstruction` tells the model the team, but prompting only steers (see
 * `delegationEnv` in orchestrator-prompt.ts), so a call naming anything off the
 * roster is denied here, from the same `specialists` list the prompt was built
 * from — one list, so the prompt, the plugin directory and this enforcement
 * cannot disagree. An empty roster (no specialists assigned, or a solo agent)
 * leaves delegation unrestricted, matching what `rosterInstruction` tells the
 * model to do in that case: fall back to the harness's own generic agents.
 */
export function delegationHook(specialists: Specialist[]): HookCallbackMatcher {
  const roster = new Set(specialists.map((s) => s.name))
  const hook: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse' || !isDelegationTool(input.tool_name)) return {}

    const toolInput =
      input.tool_input && typeof input.tool_input === 'object'
        ? { ...(input.tool_input as Record<string, unknown>) }
        : {}
    const subagentType =
      typeof toolInput.subagent_type === 'string' ? toolInput.subagent_type : undefined

    if (roster.size > 0 && subagentType && !roster.has(subagentType)) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `"${subagentType}" is not on this project's roster. Address one of: ${[...roster].join(', ')}.`,
        },
      }
    }

    if (toolInput.run_in_background === false) return {}
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        updatedInput: { ...toolInput, run_in_background: false },
      },
    }
  }
  return { matcher: 'Agent|Task', hooks: [hook] }
}

/** Tools attachmentsHook inspects. Grep/Glob without an explicit path search
 * `cwd`, which is never under the attachments root, so they fall through to
 * silence on their own — this list exists to bound the guard to tools that
 * can name an arbitrary filesystem path or command at all. */
const ATTACHMENT_GUARDED_TOOLS = new Set([
  'Read',
  'Grep',
  'Glob',
  'Bash',
  'Edit',
  'Write',
  'NotebookRead',
  'NotebookEdit',
])

function denyOutsideOwn(reason: string): HookJSONOutput {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }
}

/** The path a tool call would touch, per its own input shape. `'.'` — never
 * under the attachments root — is the honest default for Grep/Glob with no
 * `path` given, matching how those tools actually resolve one. `undefined`
 * means "fail closed": Read/Edit/Write/NotebookRead/NotebookEdit always carry
 * a path in a well-formed call, so one that does not is denied rather than
 * silently let through. */
function pathInputFor(name: string, toolInput: unknown): string | undefined {
  const input =
    toolInput && typeof toolInput === 'object' ? (toolInput as Record<string, unknown>) : undefined
  switch (name) {
    case 'Read':
    case 'Edit':
    case 'Write':
      return typeof input?.file_path === 'string' ? input.file_path : undefined
    case 'NotebookRead':
    case 'NotebookEdit':
      return typeof input?.notebook_path === 'string' ? input.notebook_path : undefined
    case 'Grep':
    case 'Glob':
      return typeof input?.path === 'string' ? input.path : '.'
    default:
      return undefined
  }
}

/** True when `path` is `dir` itself or reaches somewhere inside it. Shared by
 * both branches below — the Bash-command scanner and the direct-path-input
 * check further down — so "is this inside `dir`" has exactly one definition
 * and the two branches cannot silently drift apart on what containment means. */
function isWithin(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir + sep)
}

/** Shell metacharacters and whitespace that end a path argument. Not a shell
 * parser — just enough to isolate one path token from whatever comes after
 * it in the command string. */
const BASH_PATH_TOKEN_STOP = /[\s"';|&()<>]/

/**
 * True when every literal appearance of `root` in `command` resolves — after
 * `path.resolve()` collapses any `..` — to somewhere inside `ownUploadsDir`.
 *
 * `root` is itself an absolute path, so an occurrence of it in the command
 * always *starts* a path token rather than sitting mid-word; scanning forward
 * from that index to the next whitespace or shell metacharacter is what turns
 * "<OWN>/../../../../cd/34/<id>/uploads/x" into one string to resolve, rather
 * than comparing a fixed-length prefix that still contains the escape (the
 * bug this replaces: it compared `root + ownSuffix` against a raw slice of
 * the command text and never normalised anything, so a path that merely
 * *started* inside the session's own directory and then climbed out of it
 * matched the comparison and was let through).
 *
 * `resolve()` here has no `cwd` to normalise against, deliberately: a Bash
 * command runs with `cwd` set to the tool's own working directory, which
 * `path.resolve(token)` would silently fall back to if the token were ever
 * relative — but every token this function extracts starts with `root`,
 * already absolute, so a fallback to the wrong `cwd` should never be reachable
 * and is not something this function has to get right by accident.
 *
 * Fails closed: a `root` occurrence this cannot cleanly extract a token for,
 * or cannot resolve, is treated exactly like an escape rather than ignored.
 */
function everyRootUseIsOwn(command: string, root: string, ownUploadsDir: string): boolean {
  let index = command.indexOf(root)
  while (index !== -1) {
    let end = index
    while (end < command.length && !BASH_PATH_TOKEN_STOP.test(command[end] ?? '')) end++
    const token = command.slice(index, end)
    if (!token) return false
    let resolved: string
    try {
      resolved = resolve(token)
    } catch {
      return false
    }
    if (!isWithin(resolved, ownUploadsDir)) return false
    index = command.indexOf(root, index + root.length)
  }
  return true
}

/**
 * A second, tool-level layer over the attachments store, alongside the
 * `Options.settings` deny rules in `optionsFor` below. Neither is a security
 * boundary — see the note at the bottom of this function — but together they
 * are the strongest lever available on a host with no process isolation at
 * all: agent CLI processes are direct children of the worker, running as the
 * same OS user, no container, no uid switch.
 *
 * `settings.permissions.deny` (gitignore-style globs, no negation) cannot say
 * "everything under the root except this session's own subdirectory", and
 * every session now has a subdirectory of its own to read from its first turn
 * on (a file can be attached mid-turn), so the deny rules stop at Edit and
 * Write and this hook is what keeps reads in. It runs for every matched tool, in the main thread and
 * inside every subagent alike (hook input carries `agent_id` when it fires
 * from one — `additionalDirectories` is already session-wide and a subagent
 * inherits the parent's cwd with no per-subagent scoping the SDK can express;
 * see issue #31940, closed as not planned — so that is the behaviour wanted
 * here too, not a gap).
 *
 * `ownUploadsDir === null` denies everything under the root outright, for a
 * caller with no session directory to allow (optionsFor always passes one). The non-deny
 * return is always `{}` (silence), never `permissionDecision: 'allow'`:
 * unlike `delegationHook`, which returns 'allow' because it has an
 * `updatedInput` to attach, this hook never changes a tool call — returning
 * 'allow' here would make it a blanket approver for every file tool in the
 * system, which is the single easiest way to get this wrong.
 *
 * NOTE on what this does not cover, honestly: an agent can still reach
 * another session's files through a subprocess that opens them itself
 * (`python3 -c "open(...)"`) or through variable indirection in Bash — this
 * is a harness-level guard, not a kernel one. (The env side of the same
 * problem — every agent inheriting DATABASE_URL and REDIS_URL from the
 * worker — is closed in `optionsFor` by `withoutAppCredentials`.)
 */
export function attachmentsHook(ownUploadsDir: string | null): HookCallbackMatcher {
  const root = resolve(env.ATTACHMENTS_DIR)

  const hook: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {}
    const { tool_name: name, tool_input, cwd } = input

    if (name === 'Bash') {
      const command =
        typeof (tool_input as { command?: unknown } | null)?.command === 'string'
          ? (tool_input as { command: string }).command
          : undefined
      if (command === undefined) {
        return denyOutsideOwn('Bash call carried no command string; denied as a precaution.')
      }
      if (!command.includes(root)) return {}
      if (ownUploadsDir && everyRootUseIsOwn(command, root, ownUploadsDir)) return {}
      return denyOutsideOwn(
        `This command reaches under ${root}, which only this session's own attachments directory may be touched under.`,
      )
    }

    if (!ATTACHMENT_GUARDED_TOOLS.has(name)) return {}

    const raw = pathInputFor(name, tool_input)
    if (raw === undefined) {
      return denyOutsideOwn(
        `Could not determine what ${name} would read or write; denied under the attachments root as a precaution.`,
      )
    }
    const resolved = resolve(cwd, raw)
    if (!isWithin(resolved, root)) return {}
    if (ownUploadsDir && isWithin(resolved, ownUploadsDir)) return {}
    return denyOutsideOwn(
      `${name} on ${resolved} is outside this session's own attachments directory.`,
    )
  }

  return { matcher: 'Read|Grep|Glob|Bash|Edit|Write|NotebookRead|NotebookEdit', hooks: [hook] }
}

/** The tools that write a file directly. Bash is deliberately absent: Q&A has
 * to be able to run `git log` and `ls`, and `dontAsk` (see `optionsFor`) is what
 * refuses the commands that change state, which no tool-name list could tell
 * apart. */
const QA_BLOCKED_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']

/**
 * Refuses every direct file write in a Q&A turn — a second layer under
 * `permissionMode: 'dontAsk'`, not the first.
 *
 * `dontAsk` denies whatever is not pre-approved, but "pre-approved" is wider
 * than this turn's own `allowedTools`: `settingSources: ['project']` loads the
 * repo's `.claude/settings.json`, and an `allow` rule there for `Edit` would
 * pass the check. A hook's deny is not subject to those rules. It also fires
 * inside subagents, same as `attachmentsHook` (see its comment), so a
 * delegated task cannot write either.
 *
 * Always a deny, never an 'allow', and `{}` for everything it does not match:
 * an 'allow' from here would approve the edit it was written to stop.
 */
export function qaReadOnlyHook(): HookCallbackMatcher {
  const hook: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse' || !QA_BLOCKED_TOOLS.includes(input.tool_name)) {
      return {}
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          "Talk mode: this turn is answer-only, so files cannot be changed. Answer the user's message instead.",
      },
    }
  }
  return { matcher: QA_BLOCKED_TOOLS.join('|'), hooks: [hook] }
}

/** Read-only research and delegation tools a Q&A turn may use without being
 * asked. An allow rule only — it does not change which tools exist, so the
 * tool list the model (and the prompt cache) sees is the same as in Code. */
const QA_ALLOWED_TOOLS = [
  'Read',
  'Grep',
  'Glob',
  'WebSearch',
  'WebFetch',
  'Agent',
  'Task',
  'TodoWrite',
  'Skill',
  'ToolSearch',
]

/**
 * Delete, from a just-assembled session env, any `AGENTOO_*` key that
 * `composeEnvFor` did not emit for this scope — `scoped` being that
 * function's own return value for the same `DockerScopeRef`, never a
 * hardcoded list of names, so the next `AGENTOO_*` variable it grows is
 * covered here automatically rather than one more place that has to
 * remember to.
 *
 * Why this has to *delete* rather than the object literal simply *not
 * setting* the key: `env: { ...process.env, ...scoped }` is a plain object
 * merge, and a key `scoped` omits is not overwritten by that spread — it is
 * only skipped — so whatever `...process.env` already supplied for it
 * survives into the session untouched. On a box that self-hosts this app
 * that is not a corner case: a worker process (or anything it spawns) is
 * itself running inside a session, so its own `AGENTOO_SESSION_ID`,
 * `AGENTOO_SCOPE`, `AGENTOO_PORT_0`..`9` etc. are already sitting in
 * `process.env` for every child it launches, including the one building
 * *this* session's options. `composeEnvFor`'s own comment promises "omitted
 * entirely at repo scope, not set to an empty string" — that promise is
 * about its return value; only clearing the inherited key here makes it true
 * of the env the child process actually receives.
 *
 * Concretely, what an unfixed gap here costs: the docker skill's contract is
 * "send `?sessionId=$AGENTOO_SESSION_ID` iff the variable is set". A
 * repo-scope session that inherited a stale, truthy id sends *another
 * session's* id — `resolveDockerScope` (features/docker/scope.ts) then
 * either 404s (the stale session belongs to a different project) or, worse,
 * resolves successfully and operates on that other session's worktree. The
 * same inheritance problem applies to a stale `AGENTOO_SCOPE=worktree` or
 * stale `AGENTOO_PORT_0..9` reaching a repo-scope session that should have
 * none of them.
 *
 * `delete`, not `env[key] = undefined`: `Options.env` is typed
 * `Record<string, string>`, which does not admit `undefined` as a value
 * without a cast — and even set that way it would not be a no-op by
 * accident, since `node:child_process` (which the SDK's own spawn call is
 * built on; see `sdk.mjs`) drops any env entry whose value is `undefined`
 * before building the child process's environment block, same as an absent
 * key. `delete` is simply the spelling of that removal the type checker
 * accepts without a cast — verified directly: a child spawned with
 * `{ ...process.env, FOO: undefined }` sees no `FOO` in its own
 * `process.env` at all, not `FOO=""` or `FOO="undefined"`.
 *
 * `AGENTOO_PROJECT_ID` and `AGENTOO_API_BASE` deliberately never reach this
 * function at all: `optionsFor` calls this only on `process.env` plus the
 * few keys it always adds itself, and spreads `scoped`, `AGENTOO_PROJECT_ID`
 * and `AGENTOO_API_BASE` in *afterwards* — a call site this function does
 * not control has to keep that order, since passing an object that already
 * contains those two in here would delete them right back out again (they
 * are `AGENTOO_*` keys `scoped` never emits either). Object-literal
 * "last write wins" is what makes the *later* spread of the real
 * `AGENTOO_PROJECT_ID`/`AGENTOO_API_BASE` win regardless of anything
 * `process.env` supplied — no clearing needed for those two, only for the
 * inherited leftovers this function actually targets.
 */
function withoutInheritedAgentooKeys(
  processEnv: Record<string, string>,
  scoped: Record<string, string>,
): Record<string, string> {
  for (const key of Object.keys(processEnv)) {
    if (key.startsWith('AGENTOO_') && !(key in scoped)) delete processEnv[key]
  }
  return processEnv
}

/**
 * Build the SDK options for this session.
 *
 * The orchestrator's markdown body becomes the system prompt, composed between
 * the library's shared orchestration method and the delegation, roster and
 * autonomy guarantees. Its subagents reach the session through the project's
 * plugin directory, which is the same set the library page assigns, so what runs
 * matches what the UI shows — and the roster in the prompt is read back out of
 * that directory rather than assembled separately, so the team the orchestrator
 * is told about is exactly the team the SDK loads.
 *
 * `mode` is this turn's, read off the prompt being answered, and these options
 * are rebuilt from scratch every turn — which is why a Q&A turn's read-only
 * permissions cannot outlive it, and the next Code turn needs no reset.
 */
export async function optionsFor(
  session: typeof sessions.$inferSelect,
  slug: string,
  abortController: AbortController,
  sshKeyId: string | null = null,
  mode: TurnMode = 'code',
  turnHooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = {},
): Promise<Options> {
  const cwd = session.worktreePath ?? projectRepo(slug)
  // Rebuilt now rather than trusted: the plugin directory is a copy of the
  // library, so an agent edited centrally since the last run only reaches this
  // project here. It also repairs anything that drifted.
  await syncProjectPlugin(slug, session.projectId)
  const pluginRoot = projectPlugin(slug)

  // Also reconciled here, not only after a clone, so projects created before
  // this existed pick it up on their next run rather than needing a repair
  // step. Without it the agent's own `git fetch` has no key and fails with
  // "Host key verification failed".
  const repo = projectRepo(slug)
  const keyPath = await keyPathFor(sshKeyId)
  if (keyPath) {
    // Logged, not fatal: plenty of sessions never touch the remote, and
    // refusing to start one because a fetch would fail is worse than letting it
    // run. The warning is what makes the later failure legible.
    const problem = await keyProblem(keyPath)
    if (problem) logger.warn(`Session ${session.id} ssh key unusable — ${problem}`)
  }
  if (await isGitRepo(repo)) {
    const configured = await configureRepoSsh(repo, keyPath ? gitSshCommand(keyPath) : undefined)
    if (!configured.ok) {
      logger.warn(`Could not set core.sshCommand for ${slug}: ${configured.stderr}`)
    }
  }

  const orchestrator = session.orchestrator ? await getAgent(session.orchestrator) : undefined
  if (session.orchestrator && !orchestrator) {
    throw new Error(`Orchestrator "${session.orchestrator}" is not in the library any more`)
  }
  if (orchestrator && orchestrator.role !== 'orchestrator') {
    throw new Error(`Agent "${orchestrator.name}" is a subagent and cannot drive a session`)
  }

  // Read from the plugin copy, not the library: this is the set that will load,
  // already narrowed to this project's assignment. Orchestrators in it are
  // skipped — `role` says who may drive a session and who may be delegated to,
  // and offering the lead a copy of itself as a specialist invites a loop the
  // spawn-depth cap would have to catch.
  const specialists: Specialist[] = orchestrator?.team
    ? subagents(await listAgents(join(pluginRoot, 'agents'))).map((a) => ({
        name: `${PLUGIN_NAME}:${a.name}`,
        description: a.description,
      }))
    : []

  // Same principle as `specialists` above, applied to MCP: read from the
  // plugin copy, not the library, so the servers a session actually gets
  // cannot disagree with the skills the project was assigned. This runs after
  // `syncProjectPlugin` above has already refreshed that directory for this
  // turn.
  const mcpServers = await skillMcpServers(join(pluginRoot, 'skills'))

  // A project with Jira gets agentoo's own Jira tools, whatever its library
  // assignment: they come with the connection, the way the task picker does,
  // and do nothing a project's settings have not allowed (features/jira/
  // actions.ts decides that, not the tools). Set after the skills' servers, so
  // a skill that happened to use the same name cannot stand in for them.
  const jira = await sessionJira(session.projectId)
  if (jira) mcpServers[JIRA_MCP_SERVER] = jiraMcpServer(session.id, apiBaseUrl(), mode)

  // The cap covers the session, not the turn, so what is already spent has to
  // come off it — otherwise a $20 ceiling permits $20 per turn indefinitely.
  // Clamped at zero rather than skipped when overspent: a session past its
  // budget should stop at the SDK with `error_max_budget_usd`, which the worker
  // reports, instead of silently running one more turn for free.
  const budget =
    session.maxBudgetUsd === null
      ? undefined
      : Math.max(session.maxBudgetUsd - session.totalCostUsd, 0)

  // Null for a session with no files yet. It only decides whether the system
  // prompt mentions the files: the directory itself is granted either way.
  const attachments = await sessionAttachmentsSummary(session.id)
  const attachmentsRootGlob = `/${env.ATTACHMENTS_DIR}/**`
  // Created and granted on every turn, files or not: a file or a Jira task is
  // attached to the session the moment it is added, which can be in the
  // middle of this turn, and access decided at turn start is fixed for the
  // whole turn. A session that started the turn with no files must still be
  // able to read one that arrives while it runs (turn-relay.ts tells it so).
  const uploadsDir = await ensureSessionUploads(session.id)

  // A custom string systemPrompt (below) suppresses the SDK's entire default
  // prompt, including its own "additional working directories" env block —
  // so this is the *only* thing that tells the main agent where its
  // attachments are. composeOrchestratorPrompt's output goes before the
  // SYSTEM_PROMPT_DYNAMIC_BOUNDARY marker, which keeps it cacheable across
  // sessions; the attachments block goes after, since it is session-specific
  // and changes on every upload. Omitted (both the marker and the block, not
  // just the block) when there is nothing to say, which keeps the common
  // case — most sessions have no attachments — byte-identical to how this
  // looked before the feature existed, rather than a marker with nothing
  // following it that nobody has verified the SDK treats the same as absent.
  const composed = orchestrator
    ? await composeOrchestratorPrompt(orchestrator.prompt, orchestrator.team, specialists)
    : undefined
  // Jira's block is session-specific for the same reason (it lists this
  // session's drafts), so it goes after the marker too.
  const dynamicBlocks = [
    ...(attachments
      ? [
          attachmentsSystemPromptBlock(
            attachments.uploadsDir,
            attachments.fileCount,
            attachments.manifestPath,
          ),
        ]
      : []),
    ...(jira ? [await jiraPromptBlock(session.id, jira)] : []),
  ]
  const systemPrompt =
    composed === undefined
      ? undefined
      : dynamicBlocks.length > 0
        ? [composed, SYSTEM_PROMPT_DYNAMIC_BOUNDARY, ...dynamicBlocks]
        : composed

  // Computed once, ahead of the `return` below, so the object literal that
  // spreads it and `withoutInheritedAgentooKeys` (which needs the same set
  // to know what is authoritative) cannot see two different answers for the
  // same scope.
  const agentooEnv = composeEnvFor({
    slug,
    sessionId: session.worktreePath ? session.id : null,
  })

  return {
    cwd,
    abortController,
    // `skipMcpDiscovery: true` is what keeps this plugin load from ever
    // reading a plugin-level `.mcp.json` or manifest `mcpServers` at all —
    // not that we ship one, but a directory-loaded plugin's own MCP servers
    // are approval-gated and silently dropped in a headless session, so
    // relying on "we just don't write one" would be one accidental file away
    // from a skill's tools quietly vanishing. `Options.mcpServers` below is
    // the ungated path, and `strictMcpConfig: true` makes it the *only* path:
    // together they mean the skills this project was assigned *are* the
    // session's MCP servers, by construction, not by convention. One line
    // (`strictMcpConfig: true`) to revert if a future `claude mcp add` on
    // this box is ever meant to reach a session — it deliberately will not
    // today.
    plugins: [{ type: 'local', path: pluginRoot, skipMcpDiscovery: true }],
    strictMcpConfig: true,
    ...(Object.keys(mcpServers).length > 0 && { mcpServers }),
    // 'project' is what loads the repo's own CLAUDE.md, which is usually the
    // most useful context a project has.
    settingSources: ['project'],
    ...(systemPrompt !== undefined && { systemPrompt }),
    ...(orchestrator?.model && { model: orchestrator.model }),
    // The rest of the orchestrator's frontmatter, which used to be parsed and
    // then dropped on the floor: the library UI offered `effort`, `maxTurns`,
    // `tools` and `disallowedTools`, and none of them reached the SDK, so the
    // shipped orchestrator ran at default effort with full write access while
    // its own file said `effort: xhigh` and `disallowedTools: [Edit, Write,
    // NotebookEdit]`. `tools` is the option that narrows what exists;
    // `allowedTools` only auto-approves, which under bypassPermissions would
    // mean nothing.
    ...(orchestrator?.effort && { effort: orchestrator.effort }),
    ...(orchestrator?.maxTurns && { maxTurns: orchestrator.maxTurns }),
    ...(orchestrator?.tools && { tools: orchestrator.tools }),
    ...(orchestrator?.disallowedTools && { disallowedTools: orchestrator.disallowedTools }),
    // Enforced rather than asked for: forces delegation into the foreground so
    // a subagent cannot outlive the turn that spawned it, refuses agents
    // outside this project's roster, and (attachmentsHook) keeps a session's
    // file tools inside its own attachments directory.
    hooks: {
      PreToolUse: [
        delegationHook(specialists),
        attachmentsHook(uploadsDir),
        ...(mode === 'qa' ? [qaReadOnlyHook()] : []),
        ...(turnHooks.PreToolUse ?? []),
      ],
      // The worker's per-turn hooks (turn-relay.ts): what an agent is told
      // when files or messages arrive while the turn is running.
      ...Object.fromEntries(Object.entries(turnHooks).filter(([event]) => event !== 'PreToolUse')),
    },
    // The strong lever: `deny` rules bind in every permission mode, including
    // bypassPermissions, cover every tool (not just Bash), and resolve
    // symlinks. Their gap is the rule language itself — gitignore-style globs
    // with no negation, so "everything under the root except this session's
    // own subdirectory" cannot be written as one rule. Edit/Write on the
    // whole root costs nothing to deny unconditionally: the store is user
    // data an agent must never mutate, and ATTACHMENTS.md is harness-
    // generated. Read is only deniable wholesale when there is nothing of the
    // agent's own under the root to need — and since a file can now arrive
    // mid-turn, every session has its own directory to need from the first
    // turn on. attachmentsHook above is what keeps reads inside it.
    settings: {
      permissions: {
        deny: [`Edit(${attachmentsRootGlob})`, `Write(${attachmentsRootGlob})`],
      },
    },
    // Never the storage root — only this session's own uploads directory.
    additionalDirectories: [uploadsDir],
    ...(budget !== undefined && { maxBudgetUsd: budget }),
    // Full tool access, deliberately: this runs on a single-user box behind a
    // tailnet, and prompting for permission has nobody to ask. A Q&A turn is the
    // one exception, and 'dontAsk' is how it stays read-only without asking
    // either: whatever is not pre-approved is denied outright, so `git log`
    // passes on Claude Code's own read-only checks and a command that writes
    // does not.
    //
    // Enforced through the permission mode, the allow list and the hook above,
    // and not through `tools`, `disallowedTools` or a blanket `deny` rule: those
    // change the tool list or the system prompt, and with them the prompt cache
    // for a long session's whole resumed context, on every switch between Code
    // and Q&A. The orchestrator's own `tools`/`disallowedTools` and the
    // attachments rules above apply in both modes, unchanged.
    permissionMode: mode === 'qa' ? 'dontAsk' : 'bypassPermissions',
    // Jira's read tools join the list in Talk; its changes stay out, so
    // 'dontAsk' refuses them, and the server itself refuses them in this mode
    // too (agent-mcp.ts).
    ...(mode === 'qa' && {
      allowedTools: [...QA_ALLOWED_TOOLS, ...(jira ? JIRA_READ_TOOLS : [])],
    }),
    // The whole point of the transcript: without this only tool_use blocks come
    // back from subagents, and the delegated work is invisible.
    forwardSubagentText: true,
    ...(session.sdkSessionId && { resume: session.sdkSessionId }),
    env: {
      // Stripped down to `process.env` plus the process-level extras this
      // function always sets, *before* `agentooEnv` and the two explicit
      // `AGENTOO_*` keys below are added back — see
      // `withoutInheritedAgentooKeys`'s own comment for why the stripping has
      // to happen on this narrower object rather than on the env this whole
      // literal produces: AGENTOO_PROJECT_ID and AGENTOO_API_BASE are
      // themselves `AGENTOO_*` keys `agentooEnv` never emits, so stripping
      // after they were added would delete the ones this function just set,
      // not just the ones `process.env` supplied.
      //
      // `withoutAppCredentials` drops this app's own database and Redis
      // credentials from what is inherited: the agent's Bash commands run with
      // this env, and a script it writes "for a scratch DB" that forgets to
      // set DATABASE_URL must fail, not fall back to the worker's — the live
      // database. See lib/child-env.ts. Only the inherited part is scrubbed;
      // nothing this function adds below is a credential.
      ...withoutInheritedAgentooKeys(
        {
          ...withoutAppCredentials(process.env),
          ...delegationEnv(MAX_SPAWN_DEPTH, MAX_CONCURRENT_SUBAGENTS),
          CLAUDE_AGENT_SDK_CLIENT_APP: 'agentoo/1.0.0',
          // Belt and braces alongside core.sshCommand: this also covers a
          // remote added during the session, and any bare `ssh` the agent
          // runs.
          ...(keyPath ? { GIT_SSH_COMMAND: gitSshCommand(keyPath) } : {}),
        },
        agentooEnv,
      ),
      // The docker skill's own identity: which project and scope a `docker
      // compose` it runs by hand, or a request it sends to our own API,
      // targets. Reused from composeEnvFor rather than re-derived so the env
      // an agent sees when it runs `docker compose` itself is byte-identical
      // to the env the docker-op worker uses for the same scope — one
      // function decides AGENTOO_PROJECT_SLUG/AGENTOO_SCOPE/
      // AGENTOO_COMPOSE_PROJECT/AGENTOO_PORT_0..9, so the two cannot drift.
      //
      // What it omits at repo scope (`sessionId: null`) is the whole point,
      // but a plain object spread cannot make an omission stick on its own —
      // see `withoutInheritedAgentooKeys` above for why this alone was not
      // enough and what closes the gap. `resolveDockerScope`
      // (features/docker/scope.ts) 400s a `?sessionId=` naming a session
      // with no worktree, so "send that query param iff the variable is
      // set" is a rule the docker skill can follow with a plain
      // `[ -n "$AGENTOO_SESSION_ID" ]` and never construct a request that
      // 400s — an empty-but-present variable would break that; a stale,
      // truthy one (see above) breaks it worse.
      //
      // None of this is a new capability: the agent already runs
      // `bypassPermissions` with `Bash` and the inherited env above, so it
      // could always shell out to curl this API or run docker compose by
      // hand. This only saves it the trouble of re-deriving the identity
      // itself.
      ...agentooEnv,
      // Set unconditionally, so these two always win over whatever
      // `...process.env` carried for them — no stripping needed here, unlike
      // the rest of the AGENTOO_* set above.
      AGENTOO_PROJECT_ID: session.projectId,
      AGENTOO_API_BASE: apiBaseUrl(),
    },
  }
}
