# backend

Hono API, a separate worker and a Telegram bot, driving the **Claude Agent SDK**.

## Why three processes

A Claude session runs for minutes. It cannot live inside an HTTP request, so the
worker owns sessions and the API only talks to it through Redis. Restarting the
API never kills a running agent.

The Telegram bot is a third process for a different reason: it holds one
long-polling connection to Telegram and keeps a live status message up to date
in people's chats while a turn runs, and neither should be dropped by an API
restart, which every deploy does. See "Telegram" below.

```
API      (src/index.ts)     REST + SSE, owns Postgres reads/writes
worker   (src/worker.ts)    project setup now, Claude sessions next
telegram (src/telegram.ts)  the Telegram bot: long polling out, no listening port
Redis                       BullMQ queues + pub/sub for live output (the bot follows it too)
Postgres                    projects, sessions, and every SDK message
```

## Why the Agent SDK, not the Messages API

Agents, Skills, per-project config and sessions are Claude Code features, not API
features. The Agent SDK *is* Claude Code as a library, and it loads a project's
config the same way the CLI does — which is what makes "run agents and skills per
project" work at all.

The SDK ships its Claude Code runtime as a per-platform **optional** dependency.
Never install with optional dependencies omitted, or the SDK has no runtime.

Claude credentials (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`) are read in
exactly one place, `src/lib/credentials.ts`, never from `env` or `process.env`
directly: a turn, an idea prompt, a learning run, a compaction, Auto mode, the
health check and the model and usage probes all ask it. Where a credential comes
from is about to change (the hub-and-nodes plan puts a file synced from the hub
in front of the environment), and with one reader that change is made once. The
module imports neither `@/env` nor the database, so a process with no Redis and
no node database can use it too.

## Agents and skills

They are markdown in `LIBRARY_DIR`, not database rows — a 200-line orchestrator
prompt belongs in a file you can edit and diff, and the installer makes that
directory a git repo so your prompt iteration gets history.

```
library/
  agents/orchestrator.md      frontmatter + the prompt as the body
  skills/testing/SKILL.md
```

Agent frontmatter maps onto the SDK's `AgentDefinition`, plus one field of ours:

```yaml
---
role: orchestrator      # or subagent  <- ours
description: ...        # how Claude decides when to use it
tools: [Read, Edit]     # omit to inherit everything
model: opus
effort: xhigh
maxTurns: 40
---
The prompt body.
```

`role` is the mark that tells you, and the UI, which agents drive a session and
which are only reachable by delegation:

| role | meaning |
|---|---|
| `orchestrator` | may drive a session's main thread and delegate to subagents |
| `subagent` | only invoked by delegation, never drives a session |

Postgres stores which agents and skills a project uses, plus per-project
overrides — never the prompt body.

### Orchestrator guidance is composed automatically

An orchestrator's markdown body *is* a custom system prompt, so none of Claude
Code's built-in scaffolding applies to it — whatever it says is the entire
prompt. Asking every operator to rewrite the craft of running a team of agents
from scratch just produces the same doctrine badly, several times over. So it is
written once and every `role: orchestrator` prompt is composed from four parts,
idempotently:

| part | home | position |
|---|---|---|
| the orchestration method | `LIBRARY_DIR/prompts/orchestration-method.md` | before |
| the agent's own markdown | `LIBRARY_DIR/agents/<name>.md` | middle |
| delegation + autonomy | `src/library/orchestrator-prompt.ts` | after |
| the project's roster | the project's own plugin directory | after |

**The method is a file, not a constant.** It is a prompt, and prompts belong in
the library where a commit changes them — hardcoding it would mean a deploy to
adjust how briefs get written. It is read per composition, so an edit lands on
the next session rather than the next restart, and it sits *before* the agent's
own markdown so anything that agent says can refine or overrule it. Delete it and
orchestrators simply lose the method; they still get the two guarantees.

The method covers grounding a plan in the code, splitting by context rather than
by task list, briefing a subagent that starts blank, verifying instead of
believing a report, and owning the integration. An agent file is then free to say
only what is true of that *agent* — its role and its standards.

**Agent files say nothing about any one project.** The library is global and an
agent is assigned to many projects, so a prompt naming this repository's stack,
commands or teammates is wrong everywhere else it is used, and silently. Project
facts reach a session by the two routes that are already per-project: the repo's
own `CLAUDE.md` (loaded through `settingSources: ['project']`) and the skills
assigned to it. The seeded agents are written that way on purpose — they carry
craft, and they read the project when they get there.

**The roster is composed in, not written down.** An orchestrator is told to
delegate, so it has to know to whom; but the team is a per-project selection, and
any list baked into a prompt is wrong for the next project that selects a
different set. So the roster is read at session start from the project's plugin
directory — the very copy the SDK is about to load, freshly synced — and rendered
into a `<team>` block naming each subagent as it must actually be addressed
(`agentoo:tester`, plugin-qualified, because a brief sent to a bare `tester`
finds nothing). Only `role: subagent` entries are listed: offering the lead a
copy of itself is a loop the spawn-depth cap would have to catch. An empty
selection is a real configuration and gets a sentence saying so, rather than
silence that leaves the delegation instruction pointing at nobody.

Claude Code does list loaded agents in its Agent tool description, so this is not
the only channel — but that arrives as tool metadata, after the plan has been
shaped, whereas the roster in the system prompt is there for the first turn.

An orchestrator that works alone sets `team: false` in its frontmatter and is
composed differently: no method, no delegation instruction, no roster. For a solo agent
those are not merely unnecessary, they are wrong — they tell it to hand off the
work it exists to do. Autonomy still applies, because it describes how a
headless session behaves rather than how many agents are in it. The seeded
`global` agent is the example.

The remaining two are hardcoded because they are not craft anyone is meant to
tune. They are what the platform guarantees about a headless session, so they go
last and get the final word.

**Delegation.** Claude Code adds a delegation instruction of its own **only** when
you use its `claude_code` system-prompt preset. Anthropic's documented text for
this slot pushes the model *away* from delegating; we invert it deliberately.
That text is written for an agent doing the work itself, where a subagent is pure
overhead — an orchestrator's whole job is routing work to specialists, and a
reluctant orchestrator is just a slow single agent.

Cost is held by the lever that does not argue with the role: prompting only
steers, so fan-out is bounded by the deterministic caps
(`CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH`, `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS`,
`maxBudgetUsd`), not by talking the orchestrator out of its job.

**Autonomy.** A session runs headless on a server and often with nobody watching,
so a question is not a pause — it is a hang that burns the session. The
orchestrator never asks for permission, confirmation or a credential it was not
given.

The subtler failure it guards against is an agent treating a missing secret as
permission to stop. Credentials constrain what can be *run*, almost never what
can be *built*: the feature gets implemented in full against the documented
interface and delivered finished, and only what genuinely cannot be exercised
without that access becomes a note in the report — what is unverified, and what
it would take to verify.

## Projects

A project starts one of three ways: cloned from a remote, adopted from a folder
in `SOURCES_DIR`, or created as an empty git repository.

**Adoption is restricted to `SOURCES_DIR`, and takes a folder *name*, not a
path.** That turns what was a denylist of dangerous roots into an allowlist:
there is no list of system directories to keep current, and a project cannot be
pointed at `/etc` by construction. Symlinks are resolved before the check, so a
link inside that directory pointing out of it is refused. `SOURCES_DIR` is kept
separate from `PROJECTS_DIR` because the latter holds our own managed project
roots — listing those as adoptable would be nonsense.

One project per folder: two projects sharing a directory would have their agents
writing over each other, so an adopted folder is reported as taken.

A project is one directory under `PROJECTS_DIR` however it started:

```
projects/<slug>/
  repo/                    the clone, or a symlink to your existing folder
  worktrees/<session-id>/   git worktree per session, branch agentoo/s-<id>
  plugin/                   symlinks to the library agents/skills this project uses
    agents/  skills/
```

`plugin/` sits *beside* the repo, never inside it, so your working tree is never
dirtied and there is no `.git/info/exclude` to maintain per worktree.

Cloning happens on the worker, never inline. Git runs with prompts disabled
(`GIT_TERMINAL_PROMPT=0`, `BatchMode=yes`) so a private repo fails immediately
instead of blocking a worker forever on a passphrase nobody is there to type.
When the failure looks like an auth failure, the project moves to
`needs_manual` with the exact commands to run over SSH, and `POST
/projects/:id/retry` backs the "check again, I did the manual steps" button — if
the repo is now on disk it is adopted rather than re-cloned.

## Input that reaches a subprocess

The API has no authentication — by design, the tailnet is the perimeter. That
makes two inputs load-bearing, because a browser on the tailnet can reach the
API even from a page the operator merely visited.

**`remoteUrl` reaches `git clone`.** That is not a safe sink for an arbitrary
string: `ext::sh -c '<cmd>'` runs a shell command through git's ext transport, a
leading `-` is parsed as an option (`--upload-pack=<cmd>`), and `file://` reads
the local filesystem as a repo. So the URL is checked against an allowlist of
shapes (`https://`, `ssh://`, `user@host:path`) with whitespace, control
characters, `::` and leading dashes rejected — and git is *additionally* invoked
with `--` and `protocol.{ext,fd,file}.allow=never`, so a URL that somehow slipped
past validation still cannot execute anything. Validation runs at the API
boundary and again in the worker, because a queue payload is data.

**`existingPath` becomes a symlink Claude gets full tool access to.** Arbitrary
paths are the feature, so this is not an allowlist: it requires an absolute path,
rejects `..` and control characters, resolves symlinks with `realpath` before
judging the target, and refuses system roots (`/`, `/etc`, `/usr`, `/proc`, ...).

**CORS is off unless `CORS_ORIGINS` is set.** Reflecting the request origin would
let any page read this API's responses and drive its endpoints, since no
credential gates them.

## Sessions

A session is a unit of work on a project, and each gets **its own git worktree
on branch `agentoo/s-<id>`**. That is what lets two sessions run against the same
project at once without fighting over the working tree.

The worktree is attempted whenever the project is a git repository, *including*
one with no commits: git 2.48+ infers `--orphan` there and produces a perfectly
usable checkout, so refusing on an unborn HEAD would deny isolation to a new
project for no reason. Older git does fail that case, which is why the result is
checked rather than assumed. The fallback is to share the project checkout,
reported as `isolated: false`, because it changes whether concurrent sessions are
safe and should not be hidden.

Deleting a session removes its worktree but **keeps the branch**: it holds
whatever the session did, and deleting a session should not silently discard
work.

### Unchecked results

Two nullable columns track what the System tab's sessions dashboard needs to
show unread results: `settledAt`, set to now() by every write that moves a
session's status to `completed`, `failed` or `interrupted` (never by a move to
`idle`/`queued`/`running`), and `seenAt`, set to now() by `POST
/sessions/{id}/seen` when the operator opens a session. A session is
`unchecked` when it has settled, is not currently queued or running, and
`seenAt` is null or older than `settledAt` — the same expression the API uses
both to compute `SessionDto.unchecked` and to build the overview's `unchecked`
list, so the two can never disagree.

Both columns start null on every session that existed before they were added,
and there is no backfill: guessing a historical `settledAt` from `updatedAt`
would flag a pile of old, already-seen sessions as unchecked the moment this
shipped, for no result anyone actually needs to look at.

### Notifications

The topbar bell reuses the unchecked-results query above, plus pending
`library_suggestions` rows (see "Session learning" further down) and the
newer-release notice described under "Updates" below, rather than tracking any
of them a second time: `GET /notifications` derives its feed live, on every
request, from exactly the same `uncheckedSql` and `status = 'pending'` filter
the System tab and the Library review queue already use (and from the update
check's own stored state), so there is no second notion of membership to keep in
sync with the screens that already define it.

The only state this feature actually owns is one read-through watermark —
`notifications_read_through` in `system_settings`, `{ readThrough:
<ISO string> }` — because there are no users or logins here, so "read" can only
ever mean "read on this installation", not "read by this operator". Opening
the bell calls `POST /notifications/read` with the newest item it is showing;
the server clamps that value to the feed's *actual* newest item at the moment
the request lands and takes the max against whatever was already stored, so
the watermark only ever moves forward, a stale or clock-skewed value from the
client can never rewind it, and an item that settles in the gap between a GET
and the POST that follows it stays unread instead of being silently swept in.

`unread` is computed by comparing each item's timestamp against the watermark
in TypeScript, at millisecond precision, and deliberately never in SQL:
`library_suggestions.created_at` is a Postgres `defaultNow()` column, which
carries microsecond precision, while the watermark is a JS `Date.toISOString()`
string, which cannot name anything finer than a millisecond. A SQL `created_at
> readThrough` comparison would keep comparing that extra, unrepresentable
fraction of a millisecond against a watermark that can never catch up to it —
the newest suggestion in any given millisecond would read unread forever, no
matter how many times it was marked read. Comparing two values that have both
already been rounded to the same millisecond resolution is what makes "mark
read" actually stick.

The feed is capped at 50 items (newest first; on an exact timestamp tie a
session comes before a suggestion, which comes before the update notice), with
`truncated` set when more exist — this is a
topbar bell, not a paginated inbox, and nobody needs the 51st unread item
before dealing with the first fifty. Marking read never reaches into either
source table: it does not set a session's `seenAt` (only `POST
/sessions/{id}/seen` does that, and only opening that specific session should)
and it does not change a suggestion's `status` (only applying or rejecting it
does). Seeing that something happened is not the same as having checked it.

### Updates

The worker checks whether a newer release is out. It fetches
`https://raw.githubusercontent.com/tomasci/agentoo3/refs/heads/main/version.json`
(`{"major":1,"minor":5,"build":187}`, the file at the repo root) and compares it
with the running version, which `src/lib/version.ts` reads from this package's
`package.json` as `major.minor.build`, numerically one part at a time. Blank
`UPDATE_CHECK_URL` means that file (any `http(s)` URL is accepted; it is fetched
with a plain GET and nothing is sent to it).

**The installer sets it for a fork or a branch.** The check is only useful if it
reads the release this install would actually get, which is what **Update now**
installs ("Update now", below). So when the installer's update step runs
(`scripts/75-setup-updater.sh`) and `.env` has **no** `UPDATE_CHECK_URL` line, and
`update.conf`'s `REPO_URL` is a GitHub repository (`https://github.com/<owner>/<repo>(.git)`,
`ssh://[git@]github.com/<owner>/<repo>(.git)` or `git@github.com:<owner>/<repo>(.git)`),
it writes, through `env_set`,
`UPDATE_CHECK_URL=https://raw.githubusercontent.com/<owner>/<repo>/refs/heads/<branch>/version.json`
with the branch from `update.conf`. `refs/heads/` keeps a branch with a slash in
it (`feature/x`) an unambiguous path. A line that is already there, blank or not, is
never changed (the step only warns when it differs from what updates follow, and
how to have it derived again: delete the line and re-run `sudo
/opt/agentoo/install.sh --only update`); a repository that is not on GitHub is
left alone, so the check keeps reading the project's own file, which the step and
the installer's summary both say. `.env` is read when the API and the worker
start, and the update step runs after the backend step, so a newly written value is
picked up the next time they start (the next update, a reboot or a restart), not by
the processes already running. A `.env` line to point the check at a mocked
`version.json` when verifying the notification locally is still just that: set
`UPDATE_CHECK_URL` yourself.

There is an `update-check` queue with an hourly job scheduler
(`update-check-hourly`, a constant in `queue/index.ts`), plus one job the worker
enqueues 30 seconds after it starts. Both run the same `runUpdateCheck`, with the
reason deciding whether it may skip itself: a `boot` check does nothing when the
last *successful* check is under 5 minutes old (BullMQ fires a first-time or
overdue `every` scheduler immediately, so without this a restart would fetch
twice), and a failed last check never causes a skip. `scheduled` and `manual`
always fetch. A fetch times out after 10 seconds, and a check that fails
(unreachable, an HTTP error, a body that is not a version) is recorded, not
thrown; nothing retries it but the next tick.

The outcome lives in one `system_settings` row, `update_check`: when the last
check ran, whether it worked, a short error (never the URL or any of the
response), the latest version it has ever read, and `notifiedVersion` /
`notifiedAt`, the newest version already put in the bell. The fetch runs outside
any lock; the read-compute-write that follows holds a transaction-scoped
`pg_advisory_xact_lock`, so the worker's hourly check and an operator's manual one
cannot overwrite each other. It is not `withAdvisoryLock`, which would hold one
pool connection for the lock while the work borrows another —
`READ_THROUGH_LOCK_KEY` in `features/notifications/service.ts` explains why that
can exhaust the pool.

**Notify once.** A check announces a version only when it is newer than what is
running *and* newer than `notifiedVersion`, so every later hourly check that sees
the same version leaves the notice alone (and an operator who has read it is not
pestered again), while a still-newer release announces itself afresh. A failed
check keeps both the latest version and what was announced.

The bell shows the notice as an item with `source: 'update'` (`id` is the version
itself, not a uuid), present only while `notifiedVersion` is newer than the
running version. Upgrading therefore makes it disappear by itself — nothing has
to clear it, and no row is deleted. There is at most one.

`GET /updates` returns the stored status without touching the network, with
`updateAvailable` recomputed against the running version on every read.
`POST /updates/check` runs a check inline and returns the status — 200 even when
the check failed (`lastCheckOk: false`); only a database failure is a 500. One
caveat for anyone checking right after publishing a release: raw.githubusercontent.com
caches for about five minutes, so a check in that window can still see the old
version.

### Running a turn

A **turn** is the unit of work, not a session. `POST /sessions/{id}/messages`
records the prompt and, if nothing is already running, moves the session to
`queued` and enqueues one job. The worker claims it with a conditional
`UPDATE ... WHERE status = 'queued'` — that update is the mutex, so a duplicate
delivery finds nothing to do — runs `query()` to completion, and persists every
SDK message as it arrives.

The SDK's `resume` carries the conversation across turns, so the worker holds no
state between them and a restart costs at most the turn in flight. A turn is
never retried: by the time it can fail it has already edited files and spent
tokens.

A message sent while a turn is running is not rejected. It is stored `pending`,
and the running turn drains whatever accumulated behind it when it finishes. On
failure the queue is deliberately *not* drained — replaying the same failure
against every waiting message helps nobody — so those stay pending until the
next send. An interrupt does not drain it either, and for the same reason: an
operator who just stopped a turn is not asking for whatever queued up behind it
to run anyway. Both of `runTurn`'s interrupt exits return before the drain check
below, so a message that arrived mid-turn would otherwise sit `pending` with
nothing saying so — it isn't lost, `sendMessage` re-queues an `interrupted`
session on its next send and `runTurn` always takes the oldest pending row
first, so the stranded message still runs before whatever the operator types
next — but the worker writes a transcript notice on the way out
(`noticeStrandedPrompt`) instead of leaving that to be discovered later.

### Agent modes: Code, Talk and Auto

Every message runs in one of two modes. **Code** is the agent working normally.
**Talk** (stored and sent as `qa`, and called Q&A before it was renamed) is a
message that may only be answered: a question, a greeting, a note or feedback.
**Auto** is not a third way of running a turn but a way of choosing between those
two, per message; it has its own section below.

#### Talk (`qa`): a message that may only be answered

`POST /sessions/{id}/messages` takes an optional `mode`: `code` (the default),
`qa` or `auto`. It belongs to the one message, not the session: the Talk message
goes into the same conversation, resumed through the same SDK session id, so the agent
answers with everything it already knows — and the next Code message runs
normally, because `optionsFor` rebuilds the options from scratch every turn and
nothing carries over.

A Talk prompt is stored as `{ text, mode: 'qa' }`; a Code one stays exactly
`{ text }`, which is also what every row written before this looks like. The
worker reads the mode off the prompt it is answering (`turnModeOf`) and, for Talk,
puts `QA_MODE_INSTRUCTION` in front of the text it hands the SDK
(`composeTurnPrompt`, features/sessions/turn-mode.ts). The instruction is never
stored, so the transcript shows only what the operator typed.

Telling the agent is not what makes the turn read-only. `optionsFor` switches the
turn to `permissionMode: 'dontAsk'` — whatever is not pre-approved is denied
without a prompt — with an `allowedTools` list of read-only research and
delegation tools, and adds `qaReadOnlyHook`, a `PreToolUse` deny for
`Edit|Write|MultiEdit|NotebookEdit`. The hook is the backstop for what `dontAsk`
alone does not cover: the project's own `.claude/settings.json` is loaded
(`settingSources: ['project']`), and an allow rule there could pre-approve an
edit, in the main thread or inside a subagent.

What it deliberately does not touch is `tools`, `disallowedTools`, the system
prompt or `resume`. Changing any of them alters the tool list or the prompt the
model is given, which invalidates the prompt cache for a long session's entire
context on every switch between Code and Talk. A Talk turn can therefore still run
`ls` or `git log` (Claude Code's own read-only checks pass them under `dontAsk`),
and a Bash command that is not read-only is denied. The hook covers the
file-writing tools, not Bash, so a Bash allow rule in the project's own settings
is the one thing that can still pre-approve a state-changing command.

An auto-continuation inherits the mode of the turn that spawned it
(`recover` → `enqueueContinuation`): a Talk turn that is killed and picked back
up is stored as `{ text, auto: true, mode: 'qa' }`. Otherwise the continuation
would run with full permissions for a message the operator meant as a question.
(That `auto: true` marks a continuation the session sent itself; it has nothing
to do with Auto mode below.)

#### Auto: a small model picks Code or Talk

A message sent with `mode: 'auto'` (the web composer's default) is stored as
`{ text, mode: 'auto' }` and decided when its turn starts, in
`features/sessions/auto-mode.ts`. The worker hands a small model (the "router",
`AUTO_MODE_MODEL`, Haiku by default) two things: the message, cut to its first
8,000 characters, and the agent's last reply, cut to its last 3,000, where an
offer like "Want me to fix it?" sits — so "yes" after an offer can be read as
the approval it is. The router answers `make_changes`, `read_only` or `unclear`,
with a short reason, as structured output through the same tool-less one-shot
call the learning job and compaction use (`runOneShotQuery`).

Only `make_changes` runs as Code. `read_only`, `unclear`, and every way of not
getting an answer — a timeout (`AUTO_MODE_TIMEOUT_MS`), a missing credential,
output outside the schema — run as Talk, with the verdict `failed` for the
last. The two mistakes are not equal: Talk on a real request costs a re-send,
Code on a message that only wanted a reply can change the project unasked.

Why at the start of the turn and not at send time: the call goes through a
Claude Code subprocess and takes seconds, which would hold up the send and the
message's appearance; and a message sent while a turn is still running has to
be read against that turn's *final* reply, which does not exist yet when it is
sent. `lastAgentReply` takes the agent's most recent main-thread text at claim
time, which is exactly that reply.

The decision is merged into the prompt's payload —
`{ text, mode: 'code' | 'qa', modeDecision: { verdict, reason } }` — and the
prompt is re-published with its seq, so the transcript's "Auto…" badge becomes
"Code · auto" or "Talk · auto", with the reason as its tooltip. From then on the
row is an ordinary Code or Talk prompt: a crash-recovery re-run and any
continuation use the stored mode and never ask again. The router's cost goes on
the session's total.

It runs after the turn's heartbeat and Stop subscription are up, so a slow
decision neither looks like a dead worker nor ignores Stop; a Stop while
deciding records nothing and ends the turn as interrupted. `turnModeOf` reads an
`auto` that was never decided as Talk, so no path can run an undecided message
with write permissions. `TurnMode` (what a turn runs in, `code | qa`) and
`RequestedMode` (what a message is sent with, plus `auto`) are separate types
for the same reason: `optionsFor` cannot be handed an undecided `auto`.

The router's prompt (`MODE_ROUTER_PROMPT`) was tested by hand against Haiku
with input shaped exactly as `routerInput` shapes it. Change the two together,
and re-test a change by hand (`claude -p --model haiku --tools "" --system-prompt
"$(cat prompt.md)" '<previous_agent_message>…'`) before trusting it.

When Auto chose Talk for the latest message, the transcript offers **Run as
Code**, which sends the same text again as Code.

### A turn that was killed is not a turn that failed

"Never retried" has one exception, and it is not a retry. If the CLI process was
ended by something *outside* it — SIGTERM, SIGKILL, SIGHUP, SIGINT — the turn did
not fail, it was interrupted. `resume` still has the conversation and
`sdkSessionId` was persisted the moment the session started, so the worker writes
a notice saying what happened, queues a continuation explaining it to the model,
and carries on. Three continuations per operator message, counted back out of the
transcript, then it stops and says so.

The exception is narrow on purpose. A process that killed *itself* — SIGSEGV,
SIGABRT — crashed on this conversation and would crash again, so those keep
failing the turn, as does every ordinary non-zero exit. Retrying them would spend
real money to reproduce a bug.

The signal usually arrives as an exit code rather than a signal: the CLI handles
it and exits `128 + n`, which is why the incident this was built for showed up as
the number **143** — SIGTERM, from systemd, because a `bun test` run had been
OOM-killed inside the worker's cgroup and systemd's `OOMPolicy` defaults to
`stop`. See "Running out of memory" in the root README; `OOMPolicy=continue` on
the unit is the other half of the fix, and stops the kill spreading at all.

A killed process is one reader of this recovery path (`recover` in
`session-run.worker.ts`), not the only one. Three more conditions nudge a turn
back onto the same three-continuation budget, all of them work the turn threw
away rather than the model getting anything wrong:

A subagent the SDK's own shutdown killed mid-delegation, or spawned in the
background and then never accounted for at all, is read off `subagent_stats` on
the turn's final result (`lostSubagents`). The delegation hook already forces
every subagent to the foreground, so this should not arise while that hook
holds — but it is read back from the result rather than assumed, because the
old behaviour was to mark such a turn `completed` regardless. That field is not
in the SDK's published types, so a shape it does not recognise degrades to
"nothing lost" rather than a false alarm, and it is gated on
`started_in_background`: what the same stats mean for an ordinary foreground
delegation is equally undocumented, and nudging on that alone would misread a
session that delegated normally as one that lost work — exactly the false alarm
this gate exists to avoid.

A shell command the operator backgrounded with `run_in_background` — legitimate
mid-turn, since nothing here forces Bash to the foreground — that was still
running, or had already been killed, when the turn ended is read off a
turn-local ledger folded from the stream as it runs (`foldBackgroundCommand`,
`lostBackgroundCommands`), not off the final result: the kill for a backgrounded
`git push` behind a multi-minute pre-push hook can arrive several seconds
*after* the result that would otherwise read as "the turn finished cleanly." The
constraint this reflects is only that nothing survives the turn boundary, not
that backgrounding itself is disallowed.

A tool call the harness cancelled on its own, rather than the operator declining
it, is read off the next `user` message's `tool_result_meta`
(`cancelledWithoutInterrupt`). This session runs with
`permissionMode: 'bypassPermissions'` (`'dontAsk'` for a Talk turn — neither
prompts) and no `canUseTool` registered anywhere in
`src`, so there was never a prompt for an operator to have answered — and a
cancellation seen while the turn's own `interrupted` flag is still false was not
agentoo either, since `abortController.abort()` is agentoo's only cancel source.
Left to read that shape on its own, a model treats it as a refusal and goes
passive, asking a human to choose from a menu nobody offered. This is the one
trigger that also checks the result: it is skipped whenever the result already
says the turn stopped for a declared reason (any `error_*` subtype, including
the budget cutoff below), because a limit that is working correctly should not
be fought.

All four causes spend the same three-continuations-per-operator-message budget
and end the same way: the model is told plainly that something it started did
not finish, and to check what actually happened before trusting any claim that
it did — rather than a session going quiet and an operator finding out first.

Not everything gets nudged. `error_max_budget_usd` still fails the session
outright — a spent budget is the session correctly stopping, not lost work —
and none of the three above even run if a message arrived while the turn was
running: the drain check further up moves the session straight back to
`queued` on that alone, before budget, cancellation or lost-work get a look, so
an operator's own next message always outranks an auto-nudge rather than racing
it.

Everything in every one of these recovery paths is guarded, including the read
that counts the continuations. The killed-process path in particular runs
precisely when the machine is in trouble, so Postgres or Redis may be going down
in the same moment — and an error escaping any of them would leave the session
at `running` with no worker holding it, which the UI will not delete and will
only queue new messages behind.

Two SDK options do most of the work in the UI:

- `forwardSubagentText: true` forwards a subagent's whole conversation with
  `parent_tool_use_id` set. Without it only tool_use blocks come back and
  delegated work is invisible.
- `task_started` carries `subagent_type`, `description` and the `prompt` the
  orchestrator wrote. That is where the row headings and the visible delegation
  prompts come from — they are read off the stream, not generated.

### Streaming it out

Every message is persisted, then published to `agentoo:session:<id>`. The API
and the worker are separate processes, so Redis bridges them.

Delivery is best-effort on purpose. Each event carries its `seq`, and
`GET /sessions/{id}/events?after=<seq>` replays from the database before going
live, so a client that misses events recovers by asking for what it lacks. The
pub/sub connections are **not** BullMQ's: BullMQ needs
`maxRetriesPerRequest: null` because it blocks waiting for jobs, and that exact
setting means a publish to a Redis that is down never rejects — it waits, inside
the turn that called it. These use a bounded retry instead.

### Exporting a transcript

`GET /sessions/{id}/export` returns the whole transcript as a downloadable JSON
file: `Content-Type: application/json; charset=UTF-8`,
`Content-Disposition: attachment; filename="agentoo-session-<slug>-<id8>.json"`
(no title, or one that strips to nothing under NFKD, drops the slug and just
uses `agentoo-session-<id8>.json`), and `Cache-Control: no-store` since a
running session's transcript changes under the same URL. Like `/events`, it is
registered outside the OpenAPI router and absent from `backend/openapi.json`:
it's a download the browser navigates to, not a JSON fetch a generated client
should wrap.

### Compacting a session

`POST /sessions/{id}/compactions` condenses a session's whole conversation into
a summary and starts a **new** session from it, for when a long conversation has
outgrown being worth resuming. It answers `202` with a `SessionCompaction`
(`pending`); the work runs on the worker, and `GET
/sessions/{id}/compactions/{compactionId}` is what the UI polls until it reads
`succeeded` (`resultSessionId` is the new session) or `failed` (`error` says why).
A second request while one is `pending` or `running` returns that same row rather
than starting another: `session_compactions_active_key` is a partial unique index
on the source, so the database decides it, not a read beforehand. A source that is
`queued` or `running` is a `409` (the summary would be of a half-written turn), as
is a project that is not `ready`; a queue that is down is a `503`, with the row
marked failed so it does not hold the slot.

**The source is only ever read.** Nothing writes its `sessions` row (not even
`updatedAt`), inserts, updates or deletes one of its `messages`, or resumes,
appends to or compacts its Claude Code conversation in place. A compaction that
fails leaves no new session behind, and that is the whole reason for the next
choice.

**Why a fork, and why `/compact`.** Claude Code's built-in compaction is the best
summary available: it is what Claude Code itself would carry forward. But `/compact`
rewrites the conversation it runs in, so it runs on a fork. `forkSession` copies the
source's transcript file (under `~/.claude/projects/`) to a new one with fresh
UUIDs and never writes the source's; `query({ prompt: '/compact' })` resumes the
**fork's** id, never the source's, with no tools, no project settings (so no repo
hooks or CLAUDE.md act from this call) and a `PostCompact` callback hook that
captures `compact_summary` — the one place the text is handed over, since the stream
carries only a boundary marker. The fork is deleted afterwards, whatever happened.
The summary has Claude Code's `<analysis>` scratchpad stripped and its `<summary>`
unwrapped. A manual `/compact` keeps the last round verbatim and summarizes only what
came before it, so when the boundary says messages were preserved, the operator's last
request and the agent's final reply are read from the database and appended — the new
session does not inherit the fork's conversation, so they would otherwise be lost.

**When it falls back, and when it must not.** Only "there is nothing to fork" falls
back to a one-shot summary of the transcript stored in the database
(`method: 'transcript_summary'`): the source has no `sdkSessionId`, its directory is
gone, `forkSession` says the session is not found / has no messages / has an invalid
id, or `/compact` itself answers "Not enough messages to compact." Everything else
that is not a captured summary — an error result, an `error_*` subtype, a throw, the
timeout, a boundary with no summary, wording this code does not recognise — fails the
compaction with its reason and what it cost. Falling back there would silently spend
more money on a path the operator did not choose, and the check fails closed if Claude
Code ever rewords its own message. The fallback is a `runOneShotQuery` call (the one
the learning review uses), governed by `SESSION_COMPACTION_*` rather than `LEARNING_*`,
over a digest with larger caps (2000 characters an item, 300000 in all). A session that
was itself started from a compaction has its earlier summary prepended, so compacting
twice does not lose everything before the first.

**Seeding the new session, once.** The summary lands as a `compact_context` message
(ours, like `prompt`) at seq 0, never pending, with `{ summary, sourceSessionId,
sourceTitle, sourceTotalCostUsd, sourceBranch, method }`, and the session's `nextSeq`
is set to 1 in the same transaction so the first prompt does not collide with it. The
worker only claims pending prompts, so the context is never mistaken for one. It
reaches the model as a framed block in front of the first prompt
(`withCompactedContext`, features/sessions/turn-mode.ts), and only while the session
has no SDK session yet: once the first turn's `init` persists `sdkSessionId`, `resume`
carries the summary with the rest of the conversation, and sending it again would pay
for it on every turn. A first turn that died before `init` leaves no SDK session, so
the next turn seeds again, which is what that session needs. It is never written into
the stored prompt row — the transcript shows only what the operator typed — and the
payload is parsed when read, so a malformed row means no seed rather than an error in
the middle of a claim.

**The base branch.** When the source has its own worktree branch (`agentoo/s-<id>`),
the new worktree is cut from that branch's **local** ref with no fetch (an internal
option to `createSession` and `planBaseBranch`; nothing on the HTTP surface sets it).
That branch is usually unpushed, so a fetch would fail, cost up to 20 seconds, and
leave a misleading "may be behind" note. Uncommitted changes in the source's
worktree are not carried over, and the framed context says so. A source with no
branch (a shared checkout, or no git at all) gets an ordinary session; so does one
whose branch no longer exists, in which case `sourceBranch` is recorded as null so the
context does not claim a branch the worktree was not cut from.

**Cost.** The new session pays: the compaction's cost is added to its `totalCostUsd`,
because it exists because of that spend. A failed attempt creates no session to carry
it, so it is recorded on the compaction row's `costUsd` and nowhere else. The source's
total never changes.

**When something goes wrong after the new session exists** (`createSession` itself
failing once its row is inserted, the context insert, the final status write), the
session is deleted and so is its worktree and its branch, `agentoo/s-<new id>`. This is
the one place a session's branch is deleted: ordinarily deleting a session keeps it,
because it holds the session's work, but this one was cut from the source's tip and
never ran a turn, so it holds nothing the source branch does not. `createSession`
records the worktree on the row only after `git worktree add`, so a failure in between
leaves a worktree the row does not name; the cleanup removes it at its deterministic
path (`worktrees/<new id>`) before deleting the branch, which git would refuse while the
worktree has it checked out. Anything that could not be cleaned up (the session, the
worktree, the branch) is named in the row's `error`.

**A worker that died.** The queue has `attempts: 1` (a retry would spend the model call
again), so nothing re-drives a row whose worker was killed. Instead any request for the
source — the next `POST`, or a poll of the row — first fails every `pending`/`running`
compaction older than `SESSION_COMPACTION_TIMEOUT_MS` plus five minutes (measured from
`startedAt`, else `createdAt`), so a polling UI terminates and the source can be
compacted again. A duplicate delivery of a job is harmless for the same reason the turn
claim is: the `pending` to `running` update finds nothing.

`session_compactions` is deliberately not behind the bulk-delete guard (migration
0015): its rows are derived and cheap to lose, and the only way one is deleted is its
session going away.

Configured by `SESSION_COMPACTION_CONCURRENCY` (default 2: each is a Claude Code
subprocess reading a whole conversation), `SESSION_COMPACTION_TIMEOUT_MS` (900000) and
`SESSION_COMPACTION_MAX_BUDGET_USD` (25, passed as `maxBudgetUsd` to both the `/compact`
query and the fallback call).

### Git over ssh inside a session

The app injects `GIT_SSH_COMMAND` into the git commands it spawns itself, which
is enough to clone. It is not enough for a session: the whole point is that an
agent runs its own commands, and a bare `git fetch` in a worktree has no key
handed to it. It fails with **"Host key verification failed"**, which reads like
a missing `known_hosts` entry rather than a missing credential — and the service
account deliberately has no `~/.ssh`, so there is nothing to fall back on.

So the project's key is also written into the repository's own config as
`core.sshCommand`. Worktrees share that config, so every git invocation in the
project picks it up: ours, the agent's, and a human's over SSH. It is reconciled
after a clone, when the project's key changes, and again as a session starts —
so projects created before this heal on their next run.

Session branches also get an upstream, pointing at the branch the worktree was
cut from. Without it `git pull` stops with "no tracking information for the
current branch". `git push` stays safe: `push.default` is `simple`, which
refuses a branch whose upstream is named differently rather than quietly pushing
a session's work onto main — verified, not assumed.

### Git identity inside a session

The service user's own `~/.gitconfig` has no `[user]` section, so a commit
anywhere on the box fails with **"Author identity unknown"** unless something
sets one. Rather than injecting a global default (whose identity would that
be, across every project?) or a database column (a second place that could
drift from what is actually on disk), `GET`/`PUT`/`DELETE
/projects/{id}/git-identity` read and write exactly one thing: `user.name` /
`user.email` in the project repo's own `.git/config` (`--local`, via
`configureRepoIdentity` in `lib/git.ts` — the identical pattern
`configureRepoSsh` above already uses for `core.sshCommand`).

There is no other copy. The Settings UI and a hand edit of `.git/config` are
the same file, so whichever wrote last wins and the other reads it back
exactly — a project someone already configured by hand before this feature
shipped shows up correctly in `GET`, never overwritten by a reconcile running
anywhere else. Because worktrees share this config, every git invocation in
the project picks the identity up: a session's own commits, the editor
container, and a human running git over ssh, with **no `-c user.name=...`
needed anywhere**. `GET` also reports `effective` — what a commit would
actually carry once global/system config is taken into account too — so the
UI can tell "nothing set here, but your global config still supplies one"
apart from a project that will genuinely fail to commit.

Clearing an identity (`DELETE`) is `--unset-all`, idempotent the same way
`configureRepoSsh` is: unsetting an already-clear key is a plain success, not
an error. Once cleared, a commit in that project falls back to whatever the
global config supplies — or fails with "Author identity unknown" again if
that supplies nothing either, which is the same failure this feature exists
to let an operator fix per-project rather than by hand over ssh.

**Commit signing is not handled.** This only ever writes `user.name` /
`user.email`; `user.signingkey`, `commit.gpgsign` and everything GPG/SSH
signing needs are untouched, and a project that needs signed commits still
has to configure that by hand.

## SSH keys

Stored in `SSH_KEYS_DIR`, which the installer pins in `.env`. The fallback is
`~/.ssh/agentoo`, and `~` depends on *who is running* — keys written while the
services ran as root landed in `/root/.ssh/agentoo` and stopped being readable
the moment those services moved to the service account. ssh reports that as
`Permission denied (publickey)`, indistinguishable from a key the host rejected,
which sends you to GitHub's deploy-key settings to fix something local. The
operational path is derived from `SSH_KEYS_DIR` and the key's name, not from the
`private_key_path` column — that column records where a key was written, and is
corrected when the two disagree.

`keyProblem()` checks the file is readable *before* ssh runs, so a missing or
unreadable key says so instead of arriving as a rejection. Note that
`IdentitiesOnly=yes` does not suppress ssh's built-in default identities
(`~/.ssh/id_*`) — OpenSSH counts those as configured — so on a developer machine
a default key can also be offered. The service account has none, so there only
the project's key is ever used.

Generated as ed25519 **with no passphrase**, and there is no ssh-agent. Both are
deliberate:

- A server clones unattended, so nobody is there to type a passphrase.
- `eval "$(ssh-agent -s)"` exports variables into one shell. A long-running
  systemd worker never sees them, and the agent dies on reboot. An agent's only
  job is caching the passphrase of an encrypted key — which is exactly what we
  do not have.

Instead each clone points ssh at one specific key through `GIT_SSH_COMMAND`, so
nothing global is mutated, `~/.ssh/config` is untouched, and a project's key is
explicit. `IdentitiesOnly=yes` is set because otherwise ssh offers every default
identity and a host with a low `MaxAuthTries` answers "Too many authentication
failures".

**The private key is unreachable through the API.** It lives at 0600 under
`SSH_KEYS_DIR` (default `~/.ssh/agentoo`), only its path is in the database, and
no response schema contains it. This service has no authentication, so the only
safe design is for the secret to have no route out.

**SSH is never anonymous.** GitHub, GitLab and Bitbucket all require a key on
their ssh endpoint even for a *public* repository — anonymous access is
HTTPS-only. So `git@github.com:user/public-repo.git` fails without a key exactly
like a private one would, which is why the recovery UI offers switching the
remote to https as well as attaching a key: for a public repo, https needs no
credential at all.

`POST /ssh-keys/{id}/test` runs `ssh -T` against a host. GitHub and GitLab refuse
a shell and **exit non-zero even on success**, so the exit code is useless — the
greeting on stderr is what gets inspected.

## Docker

A per-project Docker page runs a project's own `Dockerfile`/compose setup — no
DB table, no column: the running daemon is the only record, correlated back to
a project purely by name (`agentoo-<slug>` for the compose project and the
plain-container path, `agentoo/<slug>:latest` for the built image). Reads
(state, logs) happen inline in the API process; every mutation (`up`, `stop`,
`restart`, `down`) is dispatched to the worker over its own queue
(`docker-op`), the same reason a session turn is: `docker compose up -d
--build` can take minutes and must survive an API restart.

**Both the API and the worker process need docker daemon access** — `docker` on
`PATH` and the account they run as in the `docker` group (what the installer
sets up), or a socket mount if you run them some other way — for this feature
to do anything at all; without it, `GET /projects/{id}/docker` still answers
(with `daemon.cliInstalled: false` or `daemon.available: false`), but every
mutation 503s.

Running a project's Dockerfile or compose file **is arbitrary code execution on
the host**, run at whatever privilege the daemon it talks to has. That sits
inside this app's existing threat model — no app-level auth by design, tailnet
only, CORS deliberately off (see the comment in `app.ts`) — the same reasoning
that already applies to a session's own shell access.

**What the installer actually sets up is a rootful daemon**, with `APP_USER`
(and the account that ran the installer, if different) in the `docker` group —
see `scripts/65-install-docker.sh` and the top-level README's "Docker" section.
An earlier version of this document recommended a rootless daemon instead; that
recommendation is gone because the installer never implemented it, and a
recommendation the installer contradicts is worse than no recommendation. Two
things a rootless daemon cannot do are why: dynamic host-port publishing
(`runArgs` in `args.ts` passes `-p 0:<port>` and lets the daemon pick one, which
rootless Docker's userspace port driver does not support the same way), and any
port below 1024, which a rootless daemon can never bind regardless.

Being in the `docker` group **is equivalent to passwordless root** for that
account — a container can mount `/`, and the socket has no authorization model
of its own. This is not a smaller privilege than the service account already
has to run arbitrary session shells, but it is a *different shaped* one (host
root via a socket, rather than a sandboxed worktree), so it is worth naming
rather than leaving implicit. The compensating controls are the `DOCKER-USER`
firewall block (published container ports are not reachable from the public
internet even though the daemon itself is rootful — see the top-level README)
and `DOCKER_ENABLED` below, which is the one switch that does not require
touching the host's Docker install at all to pull back.

`DOCKER_ENABLED` (default true) is the kill switch: false disables every
mutation (403) while state reads keep working, for a deployment that wants the
dashboard visible without the controls live. The installer sets this from
`DOCKER_ENABLE` (host-level: is Docker installed at all) — the two are
deliberately separate switches, so a host can have Docker installed and
`DOCKER_ENABLED=false`, or vice versa if installed by hand.

**`GET /docker/containers`** is the system-wide page's own listing: every
container the daemon knows about — `docker ps -aq` with no filter, not scoped
to one project — since this box's daemon is shared with other agentoo
installs and other tools. Each container's `com.docker.compose.project` /
`com.agentoo.*` / `com.agentoo.editor.*` labels (see `features/docker/names.ts`)
are parsed back into a candidate owner and joined against this install's own
projects and sessions in two batched queries (never one per container, since
this is meant to be polled every few seconds); an unresolved slug or session —
including one that names a session sharing its project's checkout rather than
its own worktree — reports `owner: null` rather than guessing. `ports` is only
ever the distinct published HOST port numbers, never a bind address. Always
200, same philosophy as `GET /projects/{id}/docker`: a missing CLI or an
unreachable daemon is reported through `daemon`, with `containers: []`, and
reads are never gated by `DOCKER_ENABLED`.

**`POST /docker/containers/{containerId}/stop`** stops one container by id,
`docker stop` with no `-t` (the daemon still honours each container's own
configured stop grace period), run inline like the editor feature's own
`docker rm -f` rather than queued — a single stop is short and bounded, unlike
`compose up --build`. Gated by `DOCKER_ENABLED` (403), 404s on an unknown id,
and 409s if a queued compose/dockerfile operation is already running for that
container's own project/session scope, to avoid racing it. Idempotent:
stopping an already-stopped container is still a 200 with its current state.

## Editor

Each isolated session (one with its own git worktree — see "Sessions" above)
can run its own [code-server](https://github.com/coder/code-server) container,
reached at `/api/projects/{id}/sessions/{sessionId}/editor/proxy/*` and started
from a session's own page. Like the Docker feature above, this adds no table
and no column — the running daemon is the only record of which editors exist,
correlated by the `com.agentoo.editor*` labels in `features/docker/names.ts`
(a distinct family from `com.agentoo.project`/`com.agentoo.managed`, so an
editor container never shows up on the Docker page or blocks a session's own
docker-container gate on delete).

**No published ports, ever.** The container runs with `--network none`;
code-server listens on a unix socket in a per-session runtime directory
(`${PROJECTS_DIR}/.editor/<sessionId>/code-server.sock`), bind-mounted into
the container at `/run/agentoo-editor`. The backend is what reaches that
socket, over a same-origin HTTP + WebSocket proxy — nothing about this
feature opens a new port or a new network path into the box. Browser access
to the editor (webviews, the integrated clipboard, service workers) needs
HTTPS, which on this app's tailnet-only threat model means serving over
`tailscale serve` — see the top-level README's "Serving over Tailscale".

**The proxy is same-origin, and trusts nothing the client sends but the two
path ids.** `features/editor/proxy.ts` is a raw (non-OpenAPI) router: `ANY
.../editor/proxy` 308s to the trailing-slash form, and `ANY
.../editor/proxy/*` strips that prefix and re-issues the request (or the
WebSocket upgrade) against `editorSocketPath(sessionId)` — a path always
*derived* from a freshly resolved `resolveDockerScope(projectId, sessionId)`
(cached 5s, per session), never read off anything the client provides. A unix
socket, rather than a loopback TCP port, is what makes `--network none`
actually mean no network path in: a container with a published port is
reachable by anything else on the host, while a socket file under a
0700 per-session directory is reachable only by the process that opens it.

Because there is no app-level auth, the proxy is also this feature's own
CSRF boundary: before proxying anything, it checks that an `Origin` header
(when present) names this same host — the first `X-Forwarded-Host`, else
`Host`, ports compared exactly — on every WebSocket upgrade and every
non-GET/HEAD request; a plain `GET` (the workbench page, its static assets)
is exempt, since a same-origin iframe navigation legitimately sends no
`Origin` at all. The same effective host is then stamped onto the upstream
request as `X-Forwarded-Host`, which is what lets code-server's own identical
check (`Forwarded host=` → `X-Forwarded-Host` → `Host`) agree with this one.
Both fetch to the unix socket (`redirect: 'manual'`, `decompress: false`,
`keepalive: false`) and the WebSocket dial (`ws+unix://<sock>:<path>`, a Bun
client `WebSocket` used directly rather than Hono's own `upgradeWebSocket` —
that adapter hides the raw socket and mangles binary frames) are Bun 1.4.0
features this proxy leans on directly; `keepalive: false` in particular is
what stops Bun from holding an idle upstream connection open between
requests, which would otherwise stop code-server's own
`--idle-timeout-seconds` from ever seeing zero connections.

**nginx needs no change**: this is one more path under `/api/`, which nginx
already forwards (including WebSocket upgrades — see the top-level README's
nginx config). The Vite dev server is the one thing that does: its `/api`
proxy needs `ws: true` to carry an upgrade at all, and — because it also sets
`changeOrigin: true`, which rewrites the outgoing `Host` to the backend's own
address — a `configure` hook that restamps `X-Forwarded-Host` from the
browser's real, incoming `Host` before either a plain request or a WebSocket
upgrade leaves the dev server (`frontend/vite.config.ts`).

**Runs as the worktree's own owner, never root.** The image's built-in
`fixuid` entrypoint is bypassed entirely (`--entrypoint /usr/bin/code-server`)
— fixuid is setuid-plus-passwordless-sudo, i.e. root inside the container and
root-owned files in the worktree the moment anything goes wrong, the same bug
class an earlier commit fixed for the dev stack. Instead the container is
started with `--user <uid>:<gid>` read straight off `stat()` of the worktree,
`--cap-drop ALL` and `--security-opt no-new-privileges:true`.

**No persistence.** `HOME=/tmp/home` lives in the container's own writable
layer and is gone the moment it stops — extensions, settings, anything
code-server itself would otherwise keep. v1 ships with only the built-in
TS/JS/JSON/HTML/CSS/Markdown IntelliSense and no extension marketplace, which
follows directly from `--network none`.

**Default settings, reseeded on every start.** `--user-data-dir` is the one
exception to "no persistence" above: it points at `/run/agentoo-editor/data`
— inside the same per-session runtime dir the socket lives in, never
`/tmp/home`'s writable layer — so the backend can write
`data/User/settings.json` there on the host before `docker run`, and
code-server can still read (and, if a user changes a setting inside the
running editor, rewrite) it. Before every start,
`features/editor/settings.ts` overwrites that one file with this
installation's own defaults — `config/editor-settings.json` at the repo
root, which hides the Welcome page, disables the built-in Copilot/AI
features, and keeps the secondary sidebar closed. An operator can replace
that file entirely with `EDITOR_SETTINGS_FILE` (an absolute path — see
`.env.example`), so customising the defaults never means hand-editing a
tracked file `git pull` would then conflict with. A user's own in-editor
changes last only until that editor stops: the next start resets to the
defaults, unconditionally. A missing or invalid defaults file (a typo in an
operator's override, or a packaging bug in the shipped one) never blocks the
start — the editor still comes up, just without seeded settings, and the
start log names the file and the reason.

**Lifecycle is its own queue (`editor-op`), its own Redis lock, its own
5-minute reap sweep** — deliberately separate from `docker-op` above: sharing
that queue would leak editor starts into `GET /projects/{id}/docker/operations`
and share docker's own per-scope lock, which has nothing to do with a
session's editor. `EDITOR_MAX_RUNNING` (default 2) caps how many editor
containers may run at once, enforced for real by `editor-op`'s own
`concurrency: 1`. The reaper removes any editor container whose session,
project, or worktree is gone — the same safety net a project deleted outright
relies on, since deleting a project skips the per-session teardown entirely.

`EDITOR_ENABLED` (default true) is a second, independent kill switch layered
on top of `DOCKER_ENABLED`: the effective flag (`editorEnabled` in `env.ts`)
is `DOCKER_ENABLED && EDITOR_ENABLED`, since an editor container is still a
docker container underneath.

**Reloading a workbench tab after the editor has stopped redirects to the
launcher instead of showing a raw 502.** The Editor button opens the
workbench in its own tab, whose location is the proxy path itself, so a
reload after an idle timeout, a Stop, or a restart would otherwise repeat the
same request against a socket that is no longer there. `proxy.ts` tells that
one case (a top-level document navigation, per `isDocumentNavigation`) apart
from every other 502 — a POST, an asset, an XHR, a WebSocket upgrade all
still 502 — and sends it a `303` (`Cache-Control: no-store`) to
`editorLauncherPath`, the same launcher route the Editor button opens, which
restarts the editor and lands the tab back on the workbench.

## Session learning

A background job reviews every session created in a rolling 24-hour window
and proposes changes to the shared agent/skill library — the one place craft
learned in one project can help every other project that uses the same
agents and skills. The data model, the HTTP API at `/library/learning` and
`/library/suggestions`, and the admin-configurable schedule setting are
described by that API's own OpenAPI docs; this section covers the worker
side — the background job that actually runs the review.

### It rides the session-run queue, not a queue of its own

A learning run is enqueued as job name `'learning'` on `sessionRunQueue` —
the exact queue a session turn's `'turn'` job already runs on — and
`session-run.worker.ts`'s single `Worker` dispatches on that job name:
`'learning'` runs the engine (`features/learning/engine.ts`'s `runLearning`),
anything else runs an ordinary turn. That is deliberate, not incidental: the
whole point is that a learning run is subject to the identical global
concurrency cap (`queue/session-concurrency.ts`'s `setGlobalConcurrency`) a
session turn is, and waits behind running sessions the same way a queued turn
does. A background review of yesterday's work has no business competing with
an operator's own session for the handful of concurrent Claude Code slots a
box affords — it can wait. No separate queue or worker is allowed to execute
the analysis instead; that would reintroduce exactly the resource contention
this design avoids.

### The schedule: once a day, worker-applied

The default is 04:00 UTC — neutral rather than any one operator's real-world
zone, with no DST transition of its own to land that run on the wrong side of
(see `DEFAULT_LEARNING_SCHEDULE`'s own comment in
`features/learning/schedule.ts` for why). An admin can change the time, the
IANA zone, or disable it entirely from the Library UI; that write only ever
touches `system_settings` in Postgres. The worker is the
only thing that ever touches Redis for it: `queue/learning-schedule.worker.ts`
runs a reconcile loop (tick at boot, then every ~30s) that reads the saved
schedule and, only when it actually changed since the last successful apply,
upserts or removes a single BullMQ job scheduler (`'learning-daily'`) on its
own `learning-schedule` queue — the identical API-writes-DB /
worker-applies-to-Redis split `queue/session-concurrency.ts`'s own header
documents for `max_concurrent_sessions`. Upserting never fires an immediate
run (BullMQ's own job scheduler only does that when asked to with
`immediately: true`, which this call never passes).

The scheduler's own job (name `'trigger'`) carries no payload of substance —
its whole point is "the schedule ticked". Its handler's only job is to turn
that tick into a `learning_runs` row: `windowEnd` is read off the BullMQ job's
own `opts.prevMillis` (the scheduled occurrence time, in epoch ms — BullMQ
stamps every job a job scheduler produces with this, verified against the
installed version's own source), not whenever the worker happened to get
around to processing the job, which can be much later if it was queued behind
running sessions. A `timestamp + delay` fallback covers a job that somehow
lacks that field; asking the current schedule what was last due
(`latestOccurrenceAtOrBefore`) is the last resort. A scheduled run for a
`windowEnd` that already has a row is skipped and logged rather than
duplicated — guards against a redelivered trigger — and a trigger that fires
while a run is already active (manual or scheduled) gets the same `{conflict}`
the manual "run now" button would, logged and skipped rather than retried.
The trigger only creates the row and enqueues it (`createLearningRun`,
features/learning/runs.ts); the actual analysis is what waits on the
session-run queue, per the section above.

### The window: sessions *created* in `[windowEnd − 24h, windowEnd)`

`windowEnd` is either the scheduled occurrence above, or — for a manual run —
the instant the "run now" button was pressed. The window is a session's
`createdAt`, start inclusive and end exclusive: a session created exactly at
`windowEnd` belongs to *tomorrow's* run, not this one, and a session created
exactly at `windowStart` is the oldest one this run will ever see. Sessions
with nothing worth reading — no operator prompt, no assistant output, no tool
call, nothing (`features/learning/digest.ts`'s own per-session reduction
returns null for these) — are skipped, and `sessionsAnalyzed` on the run row
counts only the sessions whose digest actually reached the model, which can
be fewer than "everything in the window" if a run budget cutoff
(`LEARNING_RUN_BUDGET_USD`) stopped it from starting every batch.

### Reads the whole library before it proposes anything

Every agent's and every skill's full current markdown, straight off disk —
never re-rendered, never a summary — goes into the review call, alongside a
compact list of the pending and rejected suggestions already on file (so the
model does not re-propose something already waiting for a human, or already
declined). That is what lets the model tell "this pattern belongs inside an
existing agent's remit" from "nothing here covers this yet", and it is also
why an agent or skill proposal that encodes a fact true of only one project
is wrong on its face: the library is global, assigned to many projects, and
this review call sees every one of them in the same pass (see "Agent files
say nothing about any one project" earlier in this document — the same rule
the review instruction itself is told to hold every candidate against).
Session digests are packed into batches under a character budget
(`features/learning/batching.ts`), each batch becoming one review call; one
oversized session's digest (already capped by `digest.ts`'s own per-item and
per-session truncation) gets a batch of its own rather than being split.

### Dedupe is semantic, and fails closed

A model-proposed candidate is checked against every current `pending` and
`rejected` `library_suggestions` row, plus every candidate this same run has
already accepted, in two layers. The first is free and exact: the same kind,
action, target name and byte-identical proposed markdown is an obvious
duplicate. The second is a dedicated judge call — a second one-shot,
tool-less model call, structured output, asked only "does this duplicate one
of these existing items, worded differently or not" — because a real
duplicate rarely arrives in identical words. If that judge call itself fails
for any reason (a bad answer, a budget cutoff, the SDK erroring out), the
engine fails *closed*: nothing from that batch is inserted, and why is
recorded in the run's own `error` — the alternative, inserting on a dedupe
check that could not actually run, risks a duplicate reaching a human's
review queue, which is worse than a candidate simply waiting for the next
run. A `rejected` suggestion blocks resurfacing the same idea for exactly as
long as its row exists; deleting it (`DELETE /library/suggestions/{id}`, only
ever available once rejected) is what the UI calls "free to propose again",
and the next run's dedupe pass genuinely has nothing left to compare against.

### Suggestions only — nothing changes without a human

The engine never writes to `LIBRARY_DIR`. Every surviving candidate becomes a
`library_suggestions` row with `status: 'pending'`, through the identical
`insertSuggestion` entry point a human-curated suggestion would use were
there one. Applying a suggestion (`POST
/library/suggestions/{id}/apply`) is the only path that ever touches a
library file, and it runs through the same `createAgent`/`updateAgent`/
`createSkill`/`updateSkill` calls the Library UI's own forms use — so every
invariant that already holds for a hand-edited item (path safety, name
validation, a project's plugin sync on its next read) holds for a
model-proposed one too. Applying also records a `library_item_versions` row,
which is what lets a reviewer see exactly what changed and, if it turns out
wrong, read back what the file said before.

Two different pending suggestions for the same target (two modify
suggestions for one agent, or two creates for the same name) can be applied
at the same moment by two different reviewers; a per-target Postgres
advisory lock (`db/client.ts`'s `withAdvisoryLock`, keyed on kind+name)
serialises the claim, the write and the version insert against each other, so
the loser's own hash check always sees the winner's write and 409s rather
than racing it onto disk.

### A stuck run cannot block every future one

At most one `learning_runs` row may be `queued` or `running` at a time
(`learning_runs_single_active_key`), which is what makes a stuck row
dangerous: left alone, it would silently block every run after it, scheduled
or manual, forever. Two independent sweeps guard against that
(`features/learning/stale.ts`, run at worker boot and on the existing
turn-reconcile schedule, `queue/turn-reconcile.worker.ts`): a `running` row
whose heartbeat (touched every ~30s while `runLearning` is actually working,
mirroring a session turn's own heartbeat) has gone stale for three ticks is
marked `failed` — the worker holding it almost certainly died mid-run, and
nothing is re-run, the same "never retry, it already spent money" policy a
session turn's own recovery follows. A `queued` row whose BullMQ job no
longer exists, or already settled without the row ever having been claimed,
is marked `failed` too — unless the row's own enqueue was only just
attempted and never confirmed (`enqueueAttemptedAt`/`enqueuedAt`, see
`db/schema.ts`'s comment on `learning_runs`), in which case it gets a short
grace period first, so a sweep that happens to land in the gap between
`createLearningRun`'s insert and its enqueue call cannot fail a run that was
never actually lost. A job still legitimately waiting its turn behind
running sessions is left alone; that is normal, not stuck.

### Everything else about how a run spends money

`LEARNING_MODEL` (unset = the SDK's own default), `LEARNING_MAX_TURNS`,
`LEARNING_CALL_BUDGET_USD` and `LEARNING_CALL_TIMEOUT_MS` bound one review or
judge call in isolation, mirroring the Idea Manager's own `IDEA_PROMPT_*`
knobs for the identical reason: a tool-less, structured-output SDK call,
nothing like a session turn. `LEARNING_RUN_BUDGET_USD` bounds a whole run,
summed across every call it makes; once reached, the run stops *starting*
new calls (whatever it already produced stays) and says so in its own
`error`, rather than failing outright. `LEARNING_BATCH_CHARS` is the packing
budget batching.ts packs session digests against. See `.env.example` for
every default.


## Automations

Per-project, cron-scheduled prompts. Each one has a name, a 5-field cron
expression plus an IANA timezone, a free-text prompt, and a `paused` flag.
When its schedule comes due, the system creates a **brand-new session** for
the project, seeded with the prompt, and links it to the automation that
created it — never a reuse or an append of an earlier automation-created
session, even one still open or running. A paused automation stays visible
and editable, but never fires; an edit takes effect on the automation's next
run, and a delete stops every future one. See `features/automations/` for
the HTTP surface and `db/schema.ts`'s own `automations`/`automation_runs`
tables, modelled deliberately on the Idea Manager's `ideas`/`idea_runs`
pair above — read that section first if this one looks familiar.

### A DB-driven sweep, not a job scheduler per automation

The learning job's own schedule (above) is a single, admin-configured daily
tick, which is exactly the shape a BullMQ job scheduler fits: one setting,
one scheduler, a worker-side reconcile loop keeping the two in sync. An
automation is a *user-created row*, arbitrarily many of them, each editable
and deletable independently — mirroring that approach would mean upserting
and removing a BullMQ job scheduler on every create/edit/delete/pause, with
the API writing to Redis directly (or the worker polling Postgres for
*schedule changes* on top of the schedule itself) just to keep the two
stores from drifting apart.

Instead, each automation carries its own `next_run_at` in Postgres, and a
single short-interval sweep (`features/automations/scheduler.ts`'s
`sweepAutomations`, every 15s — `queue/automation-sweep.worker.ts`) asks one
question: which automations are due? `paused` is a `WHERE` clause, not a
second flag the sweep has to cross-check against the stored schedule — a
paused row is never even in `automations_due_idx` (a partial index on
`next_run_at WHERE paused = false`) for that query to find. Pausing,
resuming, editing the cron, or deleting an automation outright are all just
ordinary writes to this one row; none of them touch Redis, and none of them
need a worker-side reconcile loop to notice. That is the entire reason this
is a sweep over a stored column rather than the learning job's own
scheduler-per-schedule shape: *this* feature has many independent schedules
that change constantly, and a stored `next_run_at` is the one place
"due right now" and "currently paused" can never disagree with each other.

### The claim is a conditional UPDATE, not a check-then-act

Exactly like `claimIdeaForHandoff` (above), two sweep ticks — or a scheduled
tick landing on top of the worker-boot sweep — racing the same due
automation must converge on exactly one of them winning. The claim is a
single UPDATE, conditioned on the exact `next_run_at` the candidate was read
with a moment ago (`WHERE id = ? AND paused = false AND next_run_at = <the
due value>`), in the same transaction as the `automation_runs` insert that
records the firing. No row back from the UPDATE means someone else already
claimed, edited, paused or deleted it since the read; a unique violation on
`automation_runs_occurrence_key` (one row per `(automation_id,
scheduled_for)`) means two sweeps landed on the exact same due occurrence at
once. Both are a clean skip, never a crash and never a double-fire.

### One catch-up run, never a burst

If the worker was down across several of an automation's own occurrences —
an outage spanning days, say, for an hourly schedule — the claim recomputes
`next_run_at` as the first occurrence strictly *after the sweep's own
`now`*, not after the stale `next_run_at` it just claimed. That is what
turns "several missed occurrences" into exactly one run (for the due instant
that was actually stored) with the schedule landing cleanly back on track,
rather than the sweep churning through every occurrence it missed one tick
at a time.

### Always a new session, never a reuse

Unlike the Idea Manager, which lazily creates one session per idea and
reuses it across every followup, an automation's sweep calls `createSession`
on *every* firing, with no lookup of any earlier run's session at all. An
automation is meant to be reviewed and closed out like any other session —
the point of a recurring prompt is a fresh run each time, not a single
conversation that grows forever across unrelated occurrences weeks apart.
The session's title names the automation and the fired occurrence's own
wall-clock time, rendered in the automation's own timezone: `<name> ·
YYYY-MM-DD HH:mm`.

Dispatch (`createSession`, then persisting the new session id immediately,
then `sendMessage`) happens *outside* the claiming transaction — neither
call belongs inside one, since both reach their own queues and the
filesystem. The prompt actually sent, and the orchestrator/base branch/
budget used, are read off the row the claim itself returned, not off a stale
in-memory copy — which is what makes an edit saved between two firings take
effect on the very next one.

### The 5-minute floor

Every firing creates a git worktree and spends model budget, so a schedule
finer than that is refused outright, with a message saying so —
`features/automations/cron.ts`'s `validateCron` walks a candidate schedule's
next ~100 occurrences and rejects it if any two consecutive ones land less
than 5 minutes apart. The same function backs `POST
/automations/schedule-preview`'s own `valid`/`error` fields, so create,
update and the live preview the UI calls while an operator is still typing
can never disagree about what counts as a schedulable cron.

### A stalled dispatch is not retried

A run still `dispatching` more than ten minutes after its own `startedAt`
almost certainly lost the worker process that was holding it — mid
`createSession` or mid `sendMessage`, most likely a restart — and is marked
`failed` with a sentence saying so, on every sweep tick. Never re-dispatched:
exactly the same "never retry, it may have already spent real money" policy
a session turn's own recovery follows (see "A turn that was killed is not a
turn that failed" above). The next occurrence proceeds normally regardless.


## Telegram

A Telegram bot for driving sessions from a phone. It is configured entirely in
the web UI (System → Telegram); there is nothing to set in `.env` and nothing
for the installer to ask. The one optional variable, `TELEGRAM_API_BASE_URL`, is
for development and tests only (see "Architecture").

### Architecture

- **A process of its own.** `bun src/telegram.ts` (`bun run start:telegram`, or
  `bun run dev:telegram` in watch mode), installed as the systemd unit
  `agentoo-telegram` next to `agentoo-api` and `agentoo-worker` (and as the
  `telegram` service in the dev `compose.yaml`). It is small and independent of
  the worker's memory settings: it runs no agents.
- **Long polling, outbound only.** It calls `getUpdates` on Telegram's Bot API,
  so nothing listens and nothing is exposed to the internet. Telegram allows
  only one `getUpdates` client per bot, which is why a second poller on the same
  token is a problem: see "Troubleshooting". Updates are consumed at most once:
  the offset is stored before an update is handled, so a crash in the middle of
  one loses that update instead of replaying a prompt as a second agent turn.
  Messages sent before the bot was enabled are ignored, being a backlog Telegram
  held while it was off.
- **`TELEGRAM_API_BASE_URL` (optional, development and tests only).** Blank,
  the default, means `api.telegram.org`. Set to an `http(s)` URL it is where both
  the bot process and the token check on System → Telegram send their Bot API
  calls, so a developer or a test can point them at a fake Telegram. The bot
  token is part of every request path, so whatever host this names receives it:
  never set it to a host you do not control. Production leaves it unset.
- **Configuration is in `system_settings`, two keys, one writer each.**
  `telegram` is written only by the API (the on/off switch, the bot token and
  the identity `getMe` returned for it, the app link, `publicBaseUrl`, the
  menu button choice, `menuButton`, and whether the status message shows the
  agent's thoughts, `showThoughts`);
  `telegram_poller` is written only by the bot (its state, a detail line, a
  heartbeat, the bot it is polling, its resume point, and the allowlist as it
  last saw it). The two processes never write the same row, so neither needs a
  lock against the other. The bot re-reads `telegram` every five seconds and
  notices a change by comparing `updatedAt`, so enabling it, rotating the token
  or changing the app link takes effect without a restart; the allowlist is
  checked on every update, so an edit applies at once. `GET
  /api/telegram/settings` never returns the token: it says `configured` and
  nothing more.
- **The poller's state is one of four.** `idle`: the bot is off, has no token,
  or its process stopped (the detail line then says so). `running`: polling; the
  detail line carries any warning, such as a setting or the command menu that
  Telegram refused, which the bot goes on without. `conflict`: another
  `getUpdates` client holds the token (a second bot process, or a webhook), so
  the bot backs off for 30 seconds and tries again. `error`: Telegram rejected
  the token, could not be reached, or polling failed; it retries with a delay
  that grows to 30 seconds, except for a token Telegram rejected at startup,
  which waits until it is replaced.
- **Two tables** (migration `0017`). `telegram_users` is the allowlist: the
  Telegram user id (which is also the id of their private chat with the bot),
  an operator's label, a default mode, and what the bot has learned about them
  (display name, language, and `unreachable_at` when Telegram refused delivery
  to them). `telegram_topics` binds one Telegram topic, `(chat_id,
  message_thread_id)`, to one session, with the topic's mode and
  `last_relayed_seq`, the position up to which the session's turns have been
  relayed. Migration `0018` added two nullable columns to it, `status_message_id`
  and `status_prompt_seq`: the Telegram message that is the running turn's
  status, and the seq of that turn's prompt, which is where its transcript is
  replayed from after a restart. Both are null while nothing is running, and
  both are cleared together. They are not always set together: `status_prompt_seq`
  may be null while a status message is stored, when the turn's prompt could not
  be identified. Then nothing is replayed after a restart (a guessed seq could
  put another turn's steps into this one's summary), so that summary has no step
  log, and its header gives no elapsed time, since the start is not known.
  Deleting a session
  leaves its row behind with a null `session_id` (a tombstone): within a
  supervisor tick the bot posts a notice in the topic ("This session was deleted
  in agentoo. This topic is no longer linked; you can delete it.") and drops the
  row. It does **not** delete or close the topic, which is left for the user to
  delete. A notice that cannot be sent is retried on later ticks, five attempts
  in all; if the user blocked the bot or already deleted the topic, the row goes
  at once. Removing a user from the allowlist drops their bindings and leaves
  the sessions. Migration `0019` added three columns to `telegram_users` for
  auto-linking: `auto_link` and `auto_link_automations` (both `false` by
  default) and a nullable `auto_link_since` (see "Auto-linking new sessions").
- **It consumes the session event stream.** One Redis connection
  (`subscribeAllSessions`, a `PSUBSCRIBE agentoo:session:*`) filtered to the
  sessions the bot follows, so the cost does not grow with the sessions. The
  event kinds it acts on are `message` (a transcript entry was appended: the
  agent's tool calls, plan, helper agents and remarks are folded into the status
  message, and a claimed prompt means a turn started), `status` (`running` or
  `queued` starts a status message; `idle`, `completed`, `failed` or
  `interrupted` with no `turn` event within ten seconds finishes it as failed
  (or done), delivers whatever finished, and for a `failed` session that sent
  nothing posts its error), `turn` (a turn ended, with how and,
  when it went wrong, why) and `session` (the title changed, so the topic is
  renamed). An answer is never taken from the events: on a `turn` event the bot
  reads the ended turns after the topic's `last_relayed_seq` from the database,
  sends them oldest first, and moves the cursor past each only after its message
  went out. Delivery is best-effort, as for browsers (see "Streaming it out"),
  and this is why a missed event costs only a delay: a restarted bot catches up
  from the cursor by the same code, instead of trusting pub/sub.
- **Topics are sessions.** Private chats run in Telegram's Threaded Mode: the root
  chat is a lobby and each topic is one session, named `<project> · <title>`
  ("new session" until it has a title). Only private chats with a user on the
  allowlist are served; anyone else gets no reply and nothing of theirs is
  stored. The bot's own messages are in Russian for a user whose Telegram
  language is `ru` (or `ru-…`) and in English for everyone else.
- **The lobby.** `/start` and `/help` show the help (with an "Open agentoo"
  button when the app link is set). `/new [title]` offers the projects that are
  ready, eight to a page, then an agent; `/sessions` offers any project, then its
  ten most recently active sessions, each marked with its status. A menu left
  idle for 30 minutes expires ("send the command again"). `/mode`, `/auto`,
  `/code`, `/talk`, `/qa` and `/stop` answer that they work inside a topic, and anything else gets a
  one-line hint. `/app` replies with an "Open agentoo" button, or says to set the
  app link when there is none. Telegram's own command menu lists only `/new`,
  `/sessions`, `/help` and `/app` (with Russian descriptions for Russian
  clients).
- **The agent picker.** `/new` offers the library's agents with `role:
  orchestrator`, read from the same place as the web UI's new-session form, with
  `orchestrator` first and the rest in the order the library lists them. With
  exactly one it does not ask and creates the session at once; with none it says
  the library has no orchestrator yet. A title given to `/new` (one line, at most
  200 characters) becomes the session's title.
- **Opening an existing session.** `/sessions` makes a topic for it and shows its
  last answer; if a turn is running, the topic shows its status message (rebuilt
  from the transcript, so it already has the steps taken so far) and receives
  its answer when it ends. A session has at most one topic per chat: asking again
  links to the one it has.
- **Inside a topic.** Text goes to the session as a prompt. `/auto`, `/code` and
  `/talk` (`/qa` still works) switch the topic's mode, as do the Auto · Code ·
  Talk buttons under each answer; `/mode` shows it (`/mode auto`, `/mode code`
  and `/mode talk` set it), and `/stop` interrupts the running turn, or says
  nothing is running. A topic starts in its user's default mode (set per user on
  System → Telegram; Auto for users and topics added since it existed). In Talk
  the agent only answers and changes nothing; in Auto each message is decided as
  described under "Agent modes" above. `/help` and `/start` show the help,
  `/new` and `/sessions` ask to be used in the main chat, `/app` answers with a
  button that opens this topic's session, and any other slash word, such as
  `/compact`, is not the bot's to refuse: it goes to the agent as the prompt, as
  typed. A session with no title takes one from the first prompt (one line of
  about 60 characters; the caption or the file name when the prompt was a file),
  which renames the topic.
- **Files.** A photo (its largest size) or a document is downloaded and attached
  to the session; its caption is the prompt, or "See the attached file." when
  there is none. Telegram does not let a bot download more than 20 MB, so a bigger
  file gets a reply saying so; a file the app itself refuses (a size or type it
  does not keep) is refused with the app's own message. An album is attached
  picture by picture, but its prompt is sent once, 1.2 seconds after the last
  picture, with the first caption it carried. Voice, audio, video (video
  notes and GIFs too), stickers, locations, contacts, polls, venues and dice get a
  "not supported" reply.
- **While a turn runs** the bot keeps one status message in the topic (silent:
  no notification) and edits it as the agent works, with a typing indicator
  alongside. It is one detailed layout, built from the session's transcript by
  `progress.ts`, a pure fold of the messages (so it can be replayed from the
  database), and it shows: the time spent and the steps taken; the agent's own
  plan, when it has made one with `TodoWrite` or the task tools (`Plan 3/7
  (43%) · Running the tests`, the percentage being that list's done over total
  and nothing else); its helper agents, running ones first, each with its type,
  what it was asked and how long it has run, a finished one only in the count
  once there are many; background shell commands, as their own line and never
  as agents; the agent's latest readable thought, from any agent and marked with
  the agent's name when it is a helper's (a thinking block that is empty or only
  a signature, and redacted thinking, are ignored); and its last five steps,
  each a tool call with its main argument, marked with the helper that took it.
  A section with nothing to say is left out, and the message is held under 3,500
  characters by dropping the least important lines first. The **Show agent
  thoughts** setting (`showThoughts`, on by default) drops only the thought line.
  The message has a **Stop** button (`st:<topic id>`, which interrupts like
  `/stop` and answers with a toast, or says nothing is running) next to "Open in
  app" when the app link is set. It is edited at most once every four seconds
  and only when what it shows changed, and at least every twenty so its clock
  moves; every send and edit goes through the chat's send queue. If the user
  deletes it, the next edit sends a new one; if they write in the topic while the
  turn runs, it is deleted and sent again below their message, so it stays the
  last thing in the chat. A status with no sign of life for two minutes has its
  session's status checked, so a lost event cannot leave "Working" up for ever.
  The old `sendMessageDraft` is no longer used.
- **When the turn ends** the status message stays and is edited into a summary
  without buttons: "✅ Done in 4:12", with the number of agents and steps, the
  plan as it stood, and the full list of steps inside an expandable quotation;
  a turn that failed or was stopped says so instead ("❌ Failed after 1:03" and
  the worker's reason, "⏹ Stopped after …", "⚠️ Stopped: turn limit reached · …").
  A log too long for one message drops its oldest steps behind a line that says
  how many. Then the answer follows as its own message, as below.
- **The answer** is sent when the turn ends: the agent's markdown converted to
  Telegram's HTML and split at its length limit, or, when that would take more
  than eight messages, a preview plus the whole text as `reply.md`. Under it go an
  "Open in app" button (only when the app link is set; it opens agentoo as a Mini
  App) and a button that shows the topic's mode and switches it. A turn that did
  not end normally opens with a line saying how: "⚠️ Stopped: turn limit
  reached", "…API error", "…execution error" or "…budget exhausted", "❌ Failed",
  "⚠️ Stalled", "⏹ Interrupted", "⚠️ The turn was abandoned", "⚠️ The turn was
  lost: the worker stopped", or "⚠️ The turn ended without a clear result" for an
  outcome the bot does not know. All but the turn limit, the budget and an
  interruption add the worker's detail, cut to 300 characters, and whatever text
  the turn did produce follows. A turn that ended normally with no text says
  "Done (no text reply)."
- **Automatic continuations and queued messages.** `continuing` (the worker re-ran the
  turn on its own after, say, a tool call the harness cancelled) is not an
  answer: nothing is sent and the status message carries on into the turn that
  follows. `drained` (the turn finished its own prompt, and a message sent
  meanwhile is queued as the next turn) is one: its status becomes a summary and
  its answer is sent at once, a `drained` turn that said nothing is skipped, and
  a fresh status message opens for the next turn. A `status` event for that turn
  that arrives before or after finds the status already there, so a topic never
  has two.
- **Restarts and reconfiguring.** The status message's id and the turn's prompt
  seq are stored on the topic (`status_message_id`, `status_prompt_seq`), so the
  bot, whenever it starts or is reconfigured (a settings change rebuilds it), takes
  over what the last run left. For each stored status it replays the session's
  messages from the stored prompt seq. A turn that has ended (its prompt has a
  verdict) has its message edited into the summary, which is cut from the turns
  after it at the engine's `result` messages; one still running is adopted and
  edited on, from the replayed state (a live event for a message the replay
  already covered is skipped); one whose message cannot be edited (deleted, too
  old) gets a new message while it runs, and just has its id forgotten once it
  has ended. None of this sends an answer: those come only from the cursor, as
  before, so nothing is sent twice. A summary that failed to write because
  Telegram was down leaves its id stored for the next start.
- **Catching up and failing to send.** Whenever the bot starts or is
  reconfigured it looks at every topic's cursor and sends what ended while nobody
  was relaying: the three newest per topic at most, each marked "(while the bot
  was offline)", the older ones skipped and the cursor moved past them. On the
  live path, a topic with more than ten turns waiting gets the newest ten. A send
  that fails is retried on the five-second tick, up to five attempts, and then
  waits and goes out with the next answer in that topic. If the user blocked the
  bot, they are marked unreachable (cleared when they next write) and the cursor
  stays where it was, so the answers are still there to send. If they deleted the
  topic in Telegram, the binding is dropped and the session is left alone.
- **The bot configures Threaded Mode itself.** Each time it starts or is
  reconfigured it turns on topics and the topic sidebar and disables user-created
  topics (Bot API 10.5, `setMySettings`), publishes its command menu and sets the
  menu button; a call Telegram refuses becomes a warning in the state's detail
  line and the bot carries on. If a Telegram client is too old to show topics,
  enable **Threaded Mode** in the @BotFather Mini App under Bot Settings →
  Threads.
- **The menu button is a setting, `menuButton` (System → Telegram).**
  Telegram's bottom-left button is the command menu or a Mini App launcher, never
  both. `app`, the default (also what a row saved before the setting existed
  reads as), opens agentoo itself there when an app link is set and is Telegram's
  default button without one; `commands` shows the command menu instead, and
  `/app` keeps the app reachable. `PUT /api/telegram/settings` takes it as an
  optional field: leaving it out keeps the stored choice. Telegram Web runs Mini
  Apps in an iframe on web.telegram.org, which is why nginx sends
  `Content-Security-Policy: frame-ancestors 'self' https://web.telegram.org`
  instead of `X-Frame-Options: SAMEORIGIN` (`scripts/66-install-nginx.sh`). The
  native apps use a webview and never needed it.
- **Showing the agent's thoughts is a setting, `showThoughts` (System →
  Telegram, "Show agent thoughts").** On by default, and what a row saved before
  the setting existed reads as (such a row must not fail its schema, which would
  drop the bot token with it). Off leaves the 💭 line out of the status message
  and changes nothing else. `GET /api/telegram/settings` returns it;
  `PUT` takes it as an optional boolean (absent keeps the stored choice, anything
  that is not a boolean is a 400). A change reconfigures the bot, which re-renders
  the running statuses with it.

### Auto-linking new sessions

A topic can appear on its own for every session that is created, so a session
started in the web UI, by an idea handoff or by another chat shows up on the
phone without `/sessions`. It is a choice per allowlisted Telegram ID (there are
no accounts, so the allowlist row is the user), made on **System → Telegram** or
with `PATCH /api/telegram/users/{telegramUserId}`:

- **`autoLink`**, "Auto-link new sessions", off by default. On, the bot creates a
  topic in that user's private chat for each new session and binds it, named
  like any topic (`<project> · <title>`, or "new session" until the session has a
  title, which renames it through the usual `session` event). Its first message
  says it was linked automatically, shows the session's last answer if it has one,
  and, for a session that is mid-turn, starts the status message and pulls the
  cursor back so the answer is relayed, exactly as "Open here" does (both go
  through `link.ts`).
- **`autoLinkAutomations`**, "Include sessions started by automations", off by
  default and only read while `autoLink` is on. An automation fires into a
  brand-new session every time, so a busy schedule would otherwise open a topic
  per firing. A session is an automation's if an `automation_runs` row names it.
  Idea handoff, web and Telegram sessions, and the sessions a compaction makes,
  are ordinary sessions.
- **No backfill.** Only sessions created at or after the moment `autoLink` went
  from off to on are linked: `telegram_users.auto_link_since` (migration `0019`,
  with `auto_link` and `auto_link_automations`) is stamped with the database's
  `now()` in that same UPDATE, kept while it stays on, and left in place when it
  is switched off (the next switch-on overwrites it). Switching off stops future
  links and leaves the topics that exist.
- **A scan, not an event.** On the five-second tick the bot reads the sessions
  after a watermark (`sessionWatermark` in the `telegram_poller` row: the
  `(created_at, id)` of the last session it finished with, compared at the
  millisecond because a JS Date has no microseconds) and links them. It runs
  whenever the bot does, even if nobody has the option on, so the watermark keeps
  up and switching it on cannot link a pile of old sessions; the first look
  starts it at "now". Because the position is stored, a session created while the
  bot was down is linked when it comes back, and a restart links nothing twice
  (the linker finds the topic already there). A stored poller row from before
  this field existed reads as "no watermark yet" rather than failing, since a row
  that fails its schema would drop `lastUpdateId` with it.
- **A delay, on purpose.** A session is looked at only once it is 15 seconds old,
  so a topic appears 15 to 20 seconds after the session. The reason is that the
  marker that says where a session came from is written after the session row:
  the scheduler records the automation run, then `createSession` inserts the
  session and cuts a git worktree, and only then is `automation_runs.session_id`
  written. A session read too early looks ordinary, and an automation session
  linked for someone who excluded automations cannot be taken back. A fixed delay
  cannot bound a slow worktree, so while an automation of the session's project
  has a run still `dispatching` with no session recorded (started before the
  session was created) the session is held, and everything after it in the scan,
  until the run records its session or ten minutes pass (the scheduler fails a run
  that old itself). A session the bot's own `/new` just made is bound by that
  flow, and by the time the scan looks it is found bound and left alone.
- **Who is skipped.** A user marked unreachable (blocked, or never pressed Start:
  Telegram answers 403, or 400 "chat not found", and the bot marks them), and a
  chat that already has a topic for the session. Several chats are linked side
  by side; one that fails does not hold up the others.
- **A failure is retried, within limits.** A topic that could not be made (the
  network, a 5xx, flood control that outlasted the send queue's retries) leaves
  the watermark in front of that session and is tried again after 5, 10, 20 and
  40 seconds. After the fifth failure a warning is logged and the session is
  given up on; the scan moves on, so one stuck session delays the rest for about
  75 seconds and no longer. A pass stops starting new sessions after 20 seconds
  and carries on next tick.

**Compaction.** Compacting a session never moves a topic: the new session is a
second session, the old one stays usable, and both are linked. A compaction is
announced from its own `session_compactions` row (a second watermark,
`compactionWatermark`, by `finished_at`), because that row is written last, after
the result session and its marker exist, so the notes need no guess about timing.
In every chat that has a topic for the source session:

- If that user auto-links and the result is newer than the moment they switched
  it on, the result gets its own topic by the same path as any new session; the
  old topic then says "Compacted into a new session → link" and the new one says
  "Continued from → link" (`https://t.me/<bot>/<thread>`).
- Otherwise the old topic gets "Compacted into a new session." with an **Open
  compacted session here** button. Its callback data is `ck:<result session id>`.
  The id is believed only as far as the database confirms it: it has to be a
  compaction's result, and the pressing chat has to have a topic for the source.
  The press makes the topic and the binding once, says "Continued from → link"
  in it, and rewrites the note into the link; a second press finds the topic and
  only links.

### Setup

1. In Telegram, message **@BotFather**, send `/newbot`, and copy the token.
2. In agentoo open **System → Telegram** and paste the token. Saving checks it
   with Telegram (`getMe`) before anything is stored.
3. Add your numeric Telegram user id to the allowlist. The page links to
   **@userinfobot**, which tells you yours.
4. Set the app link: the `https` address of agentoo your phone can reach. A
   Tailscale-only install has one if `tailscale serve` is on
   (`https://<name>.ts.net`), and so does one with its own domain. It is what
   "Open in app" and the Mini App point at, and it must be `https`.
5. Turn it on, open the bot in Telegram and press **Start**. A bot cannot start a
   chat itself, so everyone on the allowlist has to do the same once.

The bot itself works from anywhere, because it only makes outbound requests.
The Mini App is a web page served by this server, so it loads only on devices
that can reach it: on a Tailscale-only install, that means Tailscale is on.

### Security

**Anyone in the allowlist can run agents on this server, which is equivalent to
shell access.** A session's agent runs commands as the service account, with the
projects' checkouts and the deploy keys in reach. Treat the allowlist like the
list of people with an SSH login, and add only ids you have checked. An id that
is not on it is ignored. Changes to the allowlist are announced in Telegram to
the users already on it, so an addition you did not make does not go unnoticed:
every five seconds the bot compares the list with the one it last saw (kept in
the poller's state, so a change made while it was down is reported when it comes
back), and each person who was on both lists and is not marked unreachable gets
a message naming the ids added and removed, with the label or name where it
knows one, and pointing at the Telegram settings. The first look only records the list, and
someone just added or removed is told nothing.

The bot token is a credential and is stored in the database, so it is also in the
database backups (`BACKUPS_DIR`, mode 0700). The API never returns it, and it is
kept out of the logs. If it leaks, revoke it with @BotFather (`/revoke`) and paste the
new one.

### Troubleshooting

The status panel on System → Telegram shows the poller's last report.

| What you see | What it means |
|---|---|
| State `idle` | The bot is off or has no token, or its process was stopped (the detail line says "The bot process stopped."). |
| State `conflict` | Another process is polling the same token, so this bot backed off. Telegram allows one `getUpdates` client per bot. Most often a dev stack (the repo's `compose.yaml`, or a second checkout) with the same token saved in its own database. Stop that one, or give it a bot of its own. |
| "The bot process isn't running", or a heartbeat that stopped moving | `systemctl status agentoo-telegram` and `journalctl -u agentoo-telegram -n 50`. A state of `running` with an old heartbeat means it died without saying so. |
| State `error` | The detail line says why. The bot only needs outbound HTTPS to Telegram, so also check that this host can reach it. A token Telegram rejects when the bot starts is not retried until you save a valid one; other errors are retried. |
| Saving the token fails | `invalid_token`: Telegram does not know it, so check it for a stray space or a truncated paste. `telegram_unreachable`: Telegram did not answer within ten seconds, so nothing was stored and trying again is safe. |
| No topics, or the bot talks only in the main chat | Threaded Mode is off for this bot: see "The bot configures Threaded Mode itself" above. |
| A user stopped receiving messages | `unreachable_at` is set when Telegram refuses delivery because they blocked the bot or never pressed Start. It clears on their next message to it. |
| An answer did not arrive | A failed send is retried five times; after that it goes out with the next answer in the topic, or when the bot next restarts (the last three, marked as sent while it was offline). The log names the topic. |
| A topic says its session was deleted | The session is gone in agentoo. The bot leaves the topic in Telegram for you to delete. |

Per Telegram's Bot Developer Terms §6.2.6, enabling topics in private chats adds a
15% fee on Telegram Stars purchases in that bot. This bot sells nothing, so it
never applies here.

## Node drain

A node **drains** when it is asked to stop starting new work while the work it
already has finishes. That is what lets the installer and the updater restart the
worker without cutting an agent turn short (README.md, "Updating"). The
implementation is `src/queue/drain.ts` (what drains), `src/node/drain-record.ts`
(who asked), `src/node/drain-gate.ts` (the refusals below) and
`src/node/drain-watch.ts` (the safety net).

Three kinds of work, three behaviours:

| Work | While draining |
|---|---|
| Session turns, idea prompts, project setup | **Paused.** Still accepted; a queued job waits and a running one finishes. The queue's `paused` flag lives in Redis and survives a worker restart. |
| Session compaction, Docker operations, editor starts | **Refused.** The API answers `503` with `code: "node_draining"`; try again in a few minutes. Anything already running is waited for like a turn. |
| Backups, sweeps, schedules | Untouched: short, idempotent, or both. |

The record of *who* asked is one row in `system_settings` (key `node_drain`:
`owner`, `reason` of `update`, `install` or `manual`, `startedAt`). It is the
source of truth and the Redis flag follows it, so a Redis flush does not lose a
drain: the watch in the API process (every 5 seconds) re-applies the pause when
the record says draining and the queues are not paused, and resumes queues that
are paused with no record. It also ends a drain **whose owner is gone**, judged by
the owner's name:

| Owner | Gone when |
|---|---|
| `update-<runId>` | status.json no longer shows that run `running` with a heartbeat under five minutes old |
| `install-<pid>` | no process has that pid |
| anything else (`manual`, a name a later version invents) | never: only a human, with `--force` |

### The command

```
bun run node:drain begin  --owner <name> --reason update|install|manual
bun run node:drain wait   --timeout <seconds> [--json]
bun run node:drain end    --owner <name> [--force]
bun run node:drain status [--json]
```

Output is for scripts: JSON on stdout (`status` without `--json` prints a few
readable lines), anything for a human on stderr. `wait` prints one
`{"running":n,"waiting":n,"ready":bool}` line every 5 seconds until `ready`.

| Exit | Meaning |
|---|---|
| 0 | Done (`wait`: ready). |
| 1 | Anything else went wrong. |
| 2 | Usage error. |
| 3 | `wait` timed out with work still running. |
| 4 | Not the owner: `end` of somebody else's drain, or `begin` while somebody else holds one. Nothing is changed. |

`begin` by the owner that already holds the drain succeeds again, so a caller may
repeat it. It needs `DATABASE_URL` and `REDIS_URL` and nothing else. The install's
`.env` is readable only by root on a box the installer ran as root on, so run it
the way the README runs `bun run backup`:

```
sudo systemd-run --uid=agentoo --gid=agentoo --working-directory=/opt/agentoo/backend \
  -p EnvironmentFile=/opt/agentoo/.env --wait --pipe --quiet bun run node:drain status
```

To release a drain nobody is going to end (the owner is `manual`, or the watch
cannot tell): read the owner from `status`, then `end --owner <that>`, or
`end --owner x --force` to take it whatever it says.

### How the installer and the updater use it

- **A manual `install.sh`** drains from the backend step (after `bun install`,
  before migrations) under the owner `install-<pid of install.sh>`, waits up to
  `NODE_DRAIN_TIMEOUT` seconds (default 1800), restarts the worker, and ends the
  drain once the API answers. `install.sh` also ends it on any way out (a failing
  step, a signal), so a drain begun by a run that then died does not stay. A
  `SIGKILL` cannot be trapped, which is what the `install-<pid>` rule above is for.
- **The updater** begins the drain itself, under `update-<runId>`, once it holds
  the install lock (a run that is still `waiting_for_lock` has drained nothing)
  and *before* it moves the checkout, using the CLI of the release that is still
  checked out
  (the one that matches the running worker), and ends it in its exit trap, using
  whichever release is checked out by then. It hands the owner to `install.sh` in
  `AGENTOO_DRAIN_OWNER`, so the installer uses that owner and leaves ending it to
  the updater.
- Every call degrades to a warning: a checkout with no `node:drain` script, a
  missing `bun`, no worker unit installed (a first install), `NODE_DRAIN=0` or
  `--dry-run` all mean "do not drain", and the install carries on. A timeout
  restarts anyway.
- The CLI receives `DATABASE_URL` and `REDIS_URL` on its standard input (`.env` is
  read by root and handed over), never as a command-line argument.

## Update now

The action half of the Updates story. Whether a newer release is out is the check
(the "Updates" section above: `src/features/updates/`, `GET /api/updates`, the
bell notification). **Update now** (`src/features/update-run/`) installs it, and is
the only part that does. The API cannot do that itself: it runs as the service
account with `NoNewPrivileges=true`, so it has no `sudo` and starts no process. It
asks, by creating an **empty** file, and a root systemd unit does the work
(`scripts/update/agentoo-update`, installed by `scripts/75-setup-updater.sh`;
README.md, "Updating", has the operator's view). The run does not look at the
check at all: it always installs the tip of the branch in `update.conf`, so a
stale or failed check never blocks an update.

### Routes

| Route | What it does |
|---|---|
| `GET /api/updates/run` | Whether this install can update itself, the latest run, whether a request is waiting, and whether the node is draining. |
| `POST /api/updates/run` | Asks for an update: `202`, then follow `run` on the `GET`. No body. `409 update_running` while a run is in progress or a request is waiting. |
| `GET /api/updates/run/log?runId=&lines=` | The tail of a run's log, with credentials masked. |

They sit beside the check's `GET /api/updates` and `POST /api/updates/check` under
the same `updates` tag, in a feature of their own with its own schemas
(`UpdateRunState`, `UpdateRunLog`). The check's `updateAvailable` is not repeated
in them, and they say nothing about it.

`GET /api/updates/run` returns `{supported, unsupportedReason, source, current:
{version, sha}, run, runRequested, runRequestedAt, drain: {active, owner, reason,
startedAt, running, waiting}}`. `run` is `status.json` plus `stale`, or `null`.

`503` with `code: "update_unsupported"` means this install has no readable
`update.conf` or no trigger directory it can write. A request body is never read:
what is installed is decided by the root side alone, from `update.conf`. When the
trigger directory is missing, `unsupportedReason` says it is either turned off
(`UPDATE_ENABLE=0` removes it) or never installed, and gives the command that turns
it on: `UPDATE_ENABLE=1 sudo /opt/agentoo/install.sh --only update`.

`GET /api/updates/run` reports a waiting request twice: `runRequested` is a
boolean, and `runRequestedAt` is the same trigger file's modification time as an
ISO string (`null` when there is no file). The updater deletes the file as it
starts, so the UI treats a trigger older than about a minute as meaning the updater
is not picking requests up, rather than as "queued".

### The files

Paths follow `APP_NAME` (`agentoo` by default); the installer creates them and
`UPDATE_STATE_DIR`, `UPDATE_LOG_DIR` and `UPDATE_CONF_FILE` in `src/env.ts` name
them.

| Path | Owner, mode | Written by | What |
|---|---|---|---|
| `/etc/agentoo/update.conf` | root, 0644 | the installer's update step | shell `KEY=VALUE`: `REPO_URL` (no credentials), `BRANCH`, `CHECKOUT`, `APP_USER` |
| `/etc/agentoo/update.env` | root, 0600, optional | the installer's update step | `GITHUB_TOKEN=` and `GIT_SSH_COMMAND=` (letters, digits, spaces and `. _ / @ : = , ~ + % -` only); never readable by the API |
| `/var/lib/agentoo/update/` | root, 0755 | | |
| `…/git-home/` | root, 0755, empty | the updater | `HOME` of every git the updater runs, root's and the service account's: nothing in it for git to read |
| `…/mirror.git/` | root, directories 0755, files 0644 | the updater (root's `git fetch`), made on first use | a bare repository of the configured branch's whole history: the one place the updater believes what a commit contains. The service account can read it (it copies from it) and write none of it. Its own configuration: `core.hooksPath=/dev/null`, `transfer.fsckObjects=true`, no alternates. The updater refuses (`untrusted_config`) one that is a symlink, has `objects/info/alternates`, or holds anything not owned by root or writable by someone else. Delete it and the next run rebuilds it |
| `…/status.json`, `installed.json` | root, 0644 | the updater and the installer | written atomically (temp file and rename) |
| `…/trigger/` | the service account, 0755 | the API creates `update`, empty | the only directory the API writes, and `update` the only file it ever puts there |
| `/var/log/agentoo/update/<runId>.log` | root:service account, 0640 | the updater | the newest 10 are kept |
| `/run/agentoo/install.lock` | file root 0600, in a directory root:root 0755 | `install.sh` and the updater (`flock`), whichever runs first creates both | one install or update at a time. Not in `/run/lock`: that is writable by everyone, so any user could hold the lock or create the file first |

`runId` is `YYYYMMDDTHHMMSSZ-<6 hex>`, UTC. The unit removes the trigger file when
it starts, so a request made *during* a run is served by a second run afterwards,
which finds nothing to do.

### status.json (schema 1)

```json
{"schema":1,"runId":"20261207T101500Z-a1b2c3","state":"running","phase":"installing",
 "step":"backend","detail":"Running install.sh","drain":null,"pastMigration":false,
 "from":{"sha":"…40 hex…","version":"1.5.187"},"to":{"sha":"…40 hex…","version":"1.5.190"},
 "source":{"repo":"https://github.com/tomasci/agentoo3.git","branch":"main"},
 "startedAt":"…","heartbeatAt":"…","finishedAt":null,"error":null,"rollback":null,
 "logFile":"20261207T101500Z-a1b2c3.log"}
```

- **`state`**: `running`; then one of `succeeded`, `up_to_date` (nothing to do,
  no drain, no installer), `refused` (nothing was changed, and nothing was
  attempted that could fail on the network: `dirty_checkout`, `wrong_branch`,
  `not_fast_forward`, `no_config`, `untrusted_config` (a configuration, `.git`,
  lock directory or mirror somebody else could have written, or a
  `GIT_SSH_COMMAND` with shell syntax), `content_mismatch` (after the checkout was
  fast-forwarded and before the installer: a tracked file does not match the
  pinned commit; the installer did not run, the node resumed, and the checkout was
  left where it is, `rollback` is `null`; the message names up to five paths and
  says so), `lock_failed` (the install lock cannot be created or opened),
  `locked` (the install lock stayed busy for the whole wait; the message says how
  long it waited), or `fetch_failed` for a target whose `version.json` is missing
  or not three whole numbers), `failed` (the network and the objects:
  `fetch_failed` and `auth_failed` from fetching the repository into the mirror, a
  timeout, a branch that is not there, objects copied into the checkout that do
  not contain the pinned tip, or a pinned commit whose date or subject cannot be
  read; then `verify_failed`, or `install_failed`
  after migrations began), `rolled_back` (`install_failed` before migrations: the
  checkout was put back), `interrupted` (`interrupted`: stopped by a signal, a
  crash, or found dead). So `fetch_failed` is `failed` when git did not deliver
  and `refused` when it delivered a release that cannot be installed.
- **`phase`**, in order: `waiting_for_lock` (only when another install or update
  holds the install lock: state `running`, `detail` says so, the heartbeat keeps
  running, `from` is the checkout, `to` is `null`), `starting`, `fetching` (root
  fetches the branch into the mirror, then the service account copies the pinned
  commit from it), `draining`, `checkout` (the fast-forward, then the check of
  the files against the mirror, whose `detail` says so), `installing` (all the
  updater's), then the installer's
  `waiting_for_turns`, `migrating`, `restarting` and `verifying`, then the
  updater's `verifying`, `resuming` and `done`. **`step`** is the installer step
  running (`backend`, `frontend`, …). **`drain`** is `{running, waiting, deadline}`
  while it waits for turns, else `null`.
- **`pastMigration`** turns `true` immediately before `db:migrate`. After it, a
  failure is not rolled back, because only the new code understands the new
  schema: the state is `failed`, the message says to run Update again or
  `sudo /opt/agentoo/install.sh`, and the queues resume.
- **`heartbeatAt`** is refreshed every 30 seconds and by every status write. A
  `running` status whose heartbeat is over 5 minutes old, with nothing holding the
  lock, belongs to a dead run: the next `run` marks it `interrupted` and releases
  its drain, and `GET /api/updates/run` reports it as `stale` meanwhile.
- **`rollback`** is `{"attempted":true,"ok":…}` when a rollback was tried, else
  `null`.
- **`from` and `to` for a refusal that happens before the checkout is known**
  (`no_config`, `untrusted_config`): `from` is forty zeros and version `0.0.0`,
  `source` is two empty strings, `to` is `null`. They are placeholders of the right
  type, not facts.
- The `error.message` is for people and never contains a credential.

### installed.json

`{"schema":1,"sha":"…","version":"1.5.190","installedAt":"…","by":"update"|"install"}`.
Written by the updater after it has verified the result, and by `install.sh` after
a **complete** run (not `--only`, `--from`, `--resume`, a skip of anything but
`upgrade`, `--dry-run`, or a checkout with local changes). A version is
`major.minor.build` from `version.json` at that commit, each part a whole number.

### What the updater does and refuses to do

`run` reads `update.conf` (refusing what somebody else could have written, and a
`.git` that is not a plain directory); takes the install lock, announcing
`waiting_for_lock` while it waits and ending `refused`/`locked` if it never gets
it (a dead run's status is reaped, and its drain released, *before* the waiting
status replaces it, and a status whose heartbeat is still fresh belongs to a live
updater and is left alone); marks any dead run interrupted; **pins the release**:
root, in `/`, under `env -i` (only `PATH`, `LC_ALL=C`, a `HOME` root owns,
`GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_TERMINAL_PROMPT=0`,
`GIT_NO_REPLACE_OBJECTS=1`, the token header and `GIT_SSH_COMMAND` from
`update.env`) runs
`git --git-dir=<mirror> fetch --no-tags -- <REPO_URL> +refs/heads/<BRANCH>:refs/heads/<BRANCH>`
with `transfer.fsckObjects=true` (everything that arrives is hashed by index-pack
and fsck-checked), into a mirror it first checks is root's alone (see the files
table), and the mirror's `refs/heads/<BRANCH>` is the target, so `to` and what gets
merged are one commit; reads `version.json`,
the commit date and subject (and the checked-out commit's version, and whether it
is an ancestor of the pin) from the mirror as root, never from the checkout, whose
object store the service account can forge; for `run`, copies the commit into the
checkout as the service account (hooks off, replace refs off, from the mirror, a
local path, through a scratch repository whose configuration is empty and whose
objects go to the checkout's store, so `url.*.insteadOf` in `.git/config`,
`~/.gitconfig` or `XDG_CONFIG_HOME` cannot send it elsewhere) and requires it
among the objects, else `fetch_failed` (“the objects fetched into the checkout do
not contain the tip <sha>”); refuses `wrong_branch`, `dirty_checkout` or
`not_fast_forward`; drains; fast-forwards to the pinned sha; **verifies the
checkout against the mirror** (also when nothing was merged, for an install
that was never recorded as complete): as root, from `git ls-tree -r -z --full-tree <pin>` in the
mirror, every blob (100644/100755) must be a regular file whose path resolves to
itself under `$CHECKOUT` (no symlink in any directory above it), whose bytes
`git hash-object --no-filters`, run as root outside any repository in a clean
environment, hashes to the blob id, and whose owner-execute bit matches the mode;
every 120000 entry must be a symlink whose text hashes to its id; a 160000
(submodule) entry is refused. Any mismatch, or an inability to check, ends the run
`refused`/`content_mismatch` with up to five paths and the count, before the
installer: it is not started, the drain ends, and the checkout is left where it
is because its content cannot be trusted to roll back through. Only then runs
`install.sh --yes --skip upgrade` with `AGENTOO_UPDATE_RUN=1`, `AGENTOO_UPDATE_STATUS`, `AGENTOO_DRAIN_OWNER` and
`AGENTOO_UPDATE_PROTOCOL=1`; verifies that `/api/health` reports the new `version`
and that the api, worker and telegram units are active; writes `installed.json`.
Whatever happens, an exit trap rolls back when it may, releases the drain, writes
the final state and prunes logs. It exits 0 for `succeeded` and `up_to_date` and 1
otherwise.

Every git the service account runs ignores system, global and XDG configuration
(`GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`, a neutral `HOME` and
`XDG_CONFIG_HOME`) and names `--git-dir=$CHECKOUT/.git --work-tree=$CHECKOUT`, so a
`core.worktree` in `.git/config` cannot send the dirty check to a decoy tree. ssh
does not read `$HOME`, so an ssh remote still finds the account's `~/.ssh`.

It never reads the trigger file and takes no argument but `run`; it
discards `REPO_URL`, `BRANCH`, `CHECKOUT`, `GITHUB_TOKEN`, `UPDATE_REPO_URL`,
`UPDATE_BRANCH`, `UPDATE_GITHUB_TOKEN`, `UPDATE_GIT_SSH_COMMAND` and `GIT_*` from
its environment; it will not act on an `update.conf` (or `update.env`) that is
not owned by root and unwritable by anyone else, nor on an `APP_USER` of root.

**What this is not.** The updater then runs the checkout's `install.sh` as root.
The service account owns that checkout, can change files while the installer runs
(the verification is of the moment before it starts), and is in the `docker`
group, which is root-equivalent on this host, so none of the above is a boundary
against that account, and none is claimed: it makes the updater do what it says
(install the advertised commit, the files it runs being that commit's files as of
the moment before it started, look at the real checkout, not be steered by stray
git configuration, never fail silently), not more. Only tracked files are
verified, and a repository whose `.gitattributes` converts line endings or runs
filters writes files whose bytes differ from the commit's, which fails the
verification (closed).

## Commands

```
bun run dev          # API, watch mode
bun run dev:worker   # worker, watch mode
bun run dev:telegram # Telegram bot, watch mode
bun run typecheck
bun run lint
bun run db:generate  # after editing src/db/schema.ts
bun run db:migrate
bun run db:studio
bun run backup       # one database backup now, as the daily job takes it (README.md "Backups")
bun run node:drain   # begin | wait | end | status: stop a node starting turns (see "Node drain")
```

OpenAPI is served at `/api/openapi.json`; the frontend generates its client from
it with kubb.
