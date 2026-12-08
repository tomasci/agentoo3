# Hub and nodes — plan

Status: agreed with the operator on 2026-12-07. Phase U (one-click updates) is the first phase and is being built on branch `agentoo/s-5f14eb42`. Everything after it is planned, not started.

## Goal

Run agentoo on several machines — the main VPS, other VPSes, and later a Linux VM on a Mac run by a desktop companion app — from one UI. Every machine keeps its own projects, sessions and execution; one hub shows them all.

## Shape

```text
browser ──tailnet──► nginx (hub box)
                       ├─ /     → agentoo-frontend
                       └─ /api  → agentoo-hub  127.0.0.1:8100
                                    ├─ DB agentoo_hub, library (canonical), credentials
                                    └─ /api/nodes/:id/*  ──relay──┐
                                                                   │ one WebSocket,
node (any box):  agentoo-api 127.0.0.1:8000  ◄─────────────────────┘ node → hub:8101 (tailnet)
                 agentoo-worker, agentoo-telegram (one node only), DB agentoo, Redis,
                 Docker, Claude Code, library copy
```

A "both" box (today's single install) runs all of it; its primary node connects to the hub over localhost exactly like a remote node.

## Decisions

### Agreed with the operator

- Roles are **hub** and **node**; "both" = hub + primary node. The role is called "node", not "worker", because `agentoo-worker` already names the background job process.
- A node owns all project data and all execution: projects, sessions, messages, files, attachments, ideas (an idea always belongs to one project), automations, compactions, env files, ssh keys, Docker, the editor, sources, worktrees, its own Postgres/Redis/queues, and its concurrency limit. Spend caps are already per session/idea/automation and stay with the node; there is no global spend cap.
- The hub stores no project or session data. A node's data shows in the UI while the node is connected, disappears when it disconnects, and reappears when it reconnects. Disconnecting never stops work on the node.
- The hub owns the frontend, the library (canonical) and its version history, learning suggestions, prompts, what's-new, credentials, and the node registry and pairing.
- Learning runs on nodes behind a per-node switch, on only for the primary node in this release.
- Every machine is on one Tailscale tailnet. The node opens the connection to the hub; the hub relays requests down it, so a node behind NAT (a VM on a laptop) works.
- Pairing: the node shows a short-lived code (in the terminal at the end of a node install, again with `sudo agentoo --only pair`, later in the Mac app); the operator approves it in the hub UI, which shows the node's Tailscale identity.
- Updates: one click updates the hub and every node. Running the installer as root from a button is accepted.
- **Node drain**: before an update restarts a node's worker, the node stops starting new turns, lets running turns finish (up to 30 minutes, then restarts anyway — the existing turn recovery resumes the turn), updates, and resumes. Turns that arrive meanwhile wait in the queue. Fully non-interactive; `NODE_DRAIN=0` restarts immediately as before.
- Revoking a node: document "rotate the Claude token"; not automated. The editor sharing the hub's web origin across nodes is accepted for the operator's own machines.

### Design decisions

1. **Hub process.** A new service `agentoo-hub` (`backend/src/hub.ts`, new) in the same backend package, with its own database `agentoo_hub`, no Redis and no queues. API on 127.0.0.1:8100. A test forbids hub code from importing node code (`@/env`, `@/db/client`, `@/queue`).
2. **Tunnel.** The node's API process opens one WebSocket to the hub on port 8101 (tailnet only; not through nginx, so the hub sees the real peer address for Tailscale WhoIs). Mutual Ed25519 authentication. Frames carry RPC calls, streamed HTTP requests (including SSE) and WebSocket channels, with per-stream flow control. Protocol version 1; later changes are additive only.
3. **Relay.** `/api/nodes/:id/X` is forwarded to the node's `/api/X`, streamed both ways. A browser closing a stream cancels it on the node (each SSE reader holds a Redis subscriber). The editor receives `X-Agentoo-Api-Base` / `X-Agentoo-Ui-Base` headers so its absolute URLs are right. When it cannot relay, the hub answers 503 with `code` `node_unknown`, `node_disconnected`, `node_update_needed` or `node_draining`.
4. **Pairing.** An 8-character code, valid 10 minutes, single use, bound to the key the node generated. No bearer tokens. Revoking marks the registry row revoked and closes the connection. The installer approves the primary node of a "both" box locally.
5. **Library.** The hub's copy is canonical. Nodes receive a versioned read-only copy — a manifest, the missing files, and a rename/delete journal so project assignments survive renames — swapped in atomically; a node's `LIBRARY_DIR` becomes a symlink to it.
6. **Credentials.** The hub stores them in a 0600 file, not in its database, so they are never in a backup. Nodes fetch them when they change and read them fresh on every turn, so changing a token needs no drain.
7. **Settings.** Every existing system setting belongs to one machine (concurrency, learning schedule, Telegram) or is hub UI state, so each is edited on its owner (through the relay for nodes). Only version updates need a drain.
8. **Notifications.** The hub serves one merged feed; each node keeps its own read watermark, so items from an offline node come back unread.
9. **Backups.** Each node backs up its own database as today; the hub backs up its database in-process.
10. **Telegram stays on a node.** Telegram allows one `getUpdates` poller per bot token, and the bot is built in-process on node data (session services, the `messages` table, a foreign key from `telegram_topics` to `sessions`, Redis events). Exactly one "Telegram node" per hub (the primary by default; `nodes.telegram_host` with a partial unique index); every other node refuses to poll. Bot links point at the hub's `/nodes/:id/...` URLs. Moving the bot to the hub is a later phase.
11. **Updates take no parameters.** "Update" always means: fast-forward this box's checkout to the tip of its configured branch and run its installer with its stored settings. The hub's "update all" updates the hub box first, then sends a parameterless `update.trigger` to each node; versions converge (repeated at most twice if a merge lands in between).
12. **No separate hub system user.** The app user is in the `docker` group, which is root-equivalent, so agents on a node are already root-equivalent; a separate hub user would protect nothing on a "both" box, and a hub-only box runs no agents. The docker group is the real boundary; changing it is a separate project.
13. **Swap for every role** — the hub builds the frontend.

## Who owns what

| | Hub | Node |
|---|---|---|
| Data | library (canonical) + version history + rename/delete journal, learning suggestions, prompts, what's-new, credentials, node registry and pairing | projects, sessions, messages, files, attachments, ideas, automations, compactions, env files, ssh keys, learning runs, suggestion outbox, Telegram users/topics |
| Settings | appearance and language (browser), credentials | concurrency, learning switch and schedule, Telegram |
| Services | frontend, relay, merged notifications, model list, hub backups, update-all | API, worker, Telegram (one node), all queues, Docker, editor, ports, usage, storage checks, node backups, its own updater |
| Flows | down to nodes: library, credentials, config version, update trigger | up to the hub: learning suggestions (outbox), status, drain progress; the hub pulls notifications |

## Phases

### Phase U — one-click update on a single box (in progress)

Works on today's single install and becomes the per-box building block of "update all".

- **Updater.** The root oneshot unit `agentoo-update.service`, started by a `.path` unit watching `/var/lib/agentoo/update/trigger/update`. The API cannot use sudo (its unit runs with `NoNewPrivileges=true`), so it only creates an empty trigger file; root never reads its content. The updater only runs updates; it does not check for them.
- **Configuration.** `/etc/agentoo/update.conf` (repository URL, branch, checkout path, app user) and optional `/etc/agentoo/update.env` (a token for a private repository), written by the installer.
- **Check.** The backend's own (`features/updates/`, `GET /api/updates`): the worker reads `version.json` hourly and once after start, keeps the result in `system_settings` (`update_check`) and puts one notification in the bell per new version. It is the only source of "is there an update"; the updater has none. The installer's update step sets `UPDATE_CHECK_URL` in `.env` from `update.conf` (GitHub repositories only, never overwriting a line that is there), so forks and `--branch` installs are told about what they would actually install.
- **Run.** Lock (`/run/agentoo/install.lock`, root-only; the status shows "waiting for another install" while it waits) → fetch into the root-owned mirror (`/var/lib/agentoo/update/mirror.git`, clean config, no alternates) and pin the commit → refuse a dirty checkout, the wrong branch or a non-fast-forward → node drain → fast-forward the checkout from the mirror → verify every tracked file in the checkout against the pinned commit in the mirror, refusing with `content_mismatch` on any difference → `install.sh --yes --skip upgrade` (the installer waits for running turns before migrating) → check the API reports the new version → end the drain. Progress in `status.json`, log in `/var/log/agentoo/update/`. A failure before migrations rolls the checkout back, and the old version keeps running.
- **Trust.** The updater installs only the commit root fetched for the configured branch, verified file by file just before the installer runs. The service account owns the checkout and is in the docker group, which is root-equivalent, so the button adds no new privilege boundary; it guarantees what gets installed, not who can change the box.
- **Node drain.** BullMQ `Queue.pause()` on the session-run, idea-prompt and project-setup queues (new turns wait); compaction, Docker actions and editor starts are refused with 503 `node_draining`. The record lives in `system_settings` (`node_drain`). CLI: `bun run node:drain begin|wait|end|status`.
- **API.** The check: `GET /api/updates`, `POST /api/updates/check`. The run, in its own feature (`features/update-run/`): `GET /api/updates/run`, `POST /api/updates/run` (no body), `GET /api/updates/run/log`.
- **UI.** System → Updates: the check's result and "Check now"; "Update now" with a confirmation; progress through the drain and restart; the existing version-skew alert offers the reload at the end.
- **Installer fixes on the way.** `install.sh` follows symlinks (so `sudo agentoo` works), Redis restarts only when its configuration changed, and worker restarts wait for running turns.

### Phase 0 — foundation (no behaviour change)

Untangle what would stop the hub from starting: a shared base environment, a logger that does not import the node environment, `backend/src/library/index.ts` split so a new `library/files.ts` takes its root as a parameter, a database factory, `lib/credentials.ts` (new) replacing the scattered credential checks (including Auto mode's), `lib/origin.ts` (new) from the editor proxy, backups taking their settings as parameters. Installer: `--role hub|node|both` (default `both`, remembered, never prompted), a roles column in the step table, `--hub <address>` for nodes.

### Phase 1 — hub and node code, switched off

The tunnel package; the hub skeleton (database, relay, pairing, registry, nodes and credentials endpoints); the node side (connection to the hub, only when `HUB_URL` is set; library and credential sync; learning outbox). Frontend foundation: a second generated client for the hub, `shared/api/node.ts` (new; per-node URLs and query keys), routes under `/n/$nodeId/...`.

### Phase 2 — the switch release (one landing)

`install.sh` installs whatever is on `main`, so this lands at once: node routes move to the hub, learning writes to the outbox, notifications split, `LIBRARY_DIR` becomes a copy, `migrate:hub-split` (copies suggestions, version history, what's-new state and the `.env` token to the hub), installer steps for the hub and pairing, nginx `/api` → hub, the Telegram host lock and node-qualified bot links, and the frontend (shell and tabs, sessions and editor, project features, hub features and the nodes UI, notifications). Migrating an existing box to "both": back up first, copy (never drop) in this release, approve the primary node locally, drain, restart.

### Phase 3 — verification

Both test suites; a guard test that no feature hard-codes `/api/` or uses a node hook outside a node scope; browser checks through the relay; a VM matrix — a fresh "both" box, hub and node on two VMs, a pre-roles box migrated in the middle of a turn, a headless node inside a VM.

### Later

- Hub-orchestrated "update all" on top of Phase U: the tunnel calls `drain.begin/end` and `update.trigger` map onto Phase U's existing code.
- Moving the Telegram bot to the hub (a tunnel-backed implementation of `features/telegram/services.ts`).
- The Mac companion app: Rust + Tauri, an Ubuntu VM through Lima, folders shared with virtio-fs at the same paths as on the Mac, a node install inside it with no frontend, the pairing code shown in the app, sleep prevented while a turn runs.

## Installer per role

| Role | Steps |
|---|---|
| node | preflight, upgrade, swap, utils, python, node, bun, claude, playwright, postgres, redis, tailscale, docker, backend, update, ufw, summary, pair |
| hub | preflight, upgrade, swap, utils, bun, postgres, tailscale, hub, frontend, nginx, update, ufw, https, summary |
| both | all of them; nginx after the hub step so `/api` never points at a hub that is not running |

## Open items

- Hub-pushed "update all" lands after the split; until then each box updates itself from its own UI.
- Changing the docker-group boundary (rootless Docker or a Docker API proxy) is out of scope.
- A real end-to-end update on a VM is the only way to exercise the systemd `.path` trigger and a full install run; the test suites cover the updater in a sandbox.
