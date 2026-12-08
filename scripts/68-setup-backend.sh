#!/usr/bin/env bash
# Backend: install dependencies, run migrations, and start the API, the worker
# and the Telegram bot.
#
# Separate services on purpose. A Claude session runs for minutes and must
# survive past any HTTP request, so the worker owns sessions and the API only
# talks to it through Redis. Restarting the API never kills a running agent.
# The Telegram bot is a third so that restarting the API, which every deploy
# does, does not drop its long-polling connection or the live previews it is
# editing in people's chats.

_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/common.sh
. "$_dir/lib/common.sh"
# shellcheck source=scripts/lib/config.sh
. "$_dir/lib/config.sh"

step_requires_role node

log_step "Backend"

[[ -f "$BACKEND_DIR/package.json" ]] || die "No package.json in $BACKEND_DIR."
have bun || die "bun is not installed. Run: $INSTALL_SH --only bun"

require_root

# Sticky, the same way NGINX_DOMAIN and UFW_TAILSCALE_ONLY already are: without
# this, a deliberate
#   WORKER_CONCURRENCY=6 sudo /opt/agentoo/install.sh --only backend
# would be undone by the next plain re-run — which derives a fresh value from
# RAM on every run where the operator did not set one — silently handing the
# operator back a number they had already moved away from.
#
# Remembered right here, before the RAM-derivation below ever runs, and not
# after: WORKER_CONCURRENCY is still either an operator's explicit value or
# still empty at this point, never yet a derived one. That is what keeps a
# plain re-run's derived guess from calcifying into a value later runs treat
# as sticky — only a value a human actually typed becomes durable. A first run
# after this change has nothing remembered yet, so it derives cleanly for
# everyone.
sticky_recall WORKER_CONCURRENCY
sticky_recall WORKER_MEMORY_HIGH
setting_remember WORKER_CONCURRENCY "$WORKER_CONCURRENCY"
setting_remember WORKER_MEMORY_HIGH "$WORKER_MEMORY_HIGH"

# Services must not run as root: Claude Code refuses to bypass permissions as
# uid 0, so every session would fail. config.sh picks a dedicated account in
# that case; create it here if it is not there yet.
if [[ "${DRY_RUN:-0}" != "1" ]]; then
  ensure_service_user "$APP_USER" "/home/$APP_USER"
fi

app_home="$(getent passwd "$APP_USER" 2>/dev/null | cut -d: -f6 || true)"
[[ -n "$app_home" ]] || die "No home directory for '$APP_USER'."

if [[ "${DRY_RUN:-0}" == "1" ]]; then
  log_info "[dry-run] would ensure the service account '$APP_USER' exists"
  log_info "[dry-run] would reassign $REPO_ROOT and the data directories to $APP_USER"
  log_info "[dry-run] would run 'bun install' in $BACKEND_DIR, drain the node (NODE_DRAIN), then run migrations"
  log_info "[dry-run] would record this install for the What's new screen"
  log_info "[dry-run] would create $PROJECTS_DIR, $SOURCES_DIR and $LIBRARY_DIR"
  log_info "[dry-run] would create $SSH_KEYS_DIR (0700) and adopt any keys from ~/.ssh/$APP_NAME"
  log_info "[dry-run] would create $ATTACHMENTS_DIR (0700) for session-scoped file attachments"
  log_info "[dry-run] would create $BACKUPS_DIR (0700) for the daily database backups"
  log_info "[dry-run] would install ${APP_NAME}-api, ${APP_NAME}-worker and ${APP_NAME}-telegram services"
  log_info "[dry-run] would restart the worker only once running turns have finished (NODE_DRAIN_TIMEOUT)"
  exit 0
fi

# APP_RUN_PATH is a test seam: it is the one place a test can put a stand-in for
# bun and git in front of the real ones.
run_as_app() { as_user "$APP_USER" env HOME="$app_home" PATH="${APP_RUN_PATH:-/usr/local/bin:/usr/bin:/bin}" "$@"; }

# --- ownership ----------------------------------------------------------------
# Before anything runs as APP_USER. An install that previously ran as root left
# a root-owned checkout and node_modules behind, and bun cannot relink into
# those as another user.
reconcile_ownership "$APP_USER" "$REPO_ROOT" "$PROJECTS_DIR" "$SOURCES_DIR" "$LIBRARY_DIR" \
  "$SSH_KEYS_DIR" "$ATTACHMENTS_DIR" "$BACKUPS_DIR"

# --- dependencies -------------------------------------------------------------
log_info "Installing dependencies (bun install)"
if [[ -f "$BACKEND_DIR/bun.lock" ]]; then
  # Never --omit optional deps here: the Agent SDK ships its Claude Code binary
  # as a per-platform optional dependency, and without it the SDK has no runtime.
  run_as_app bash -c "cd '$BACKEND_DIR' && bun install --frozen-lockfile" \
    || die "bun install failed. If dependencies changed, commit the updated lockfile."
else
  log_warn "No lockfile; installing without --frozen-lockfile."
  run_as_app bash -c "cd '$BACKEND_DIR' && bun install" || die "bun install failed."
fi
log_ok "Dependencies installed"

# --- OpenAPI document ---------------------------------------------------------
# Rendered from this machine's Hono app, so the frontend's generated client
# matches the backend actually running here rather than a committed snapshot.
log_info "Rendering the OpenAPI document"
run_as_app bash -c "cd '$BACKEND_DIR' && DATABASE_URL=unused REDIS_URL=unused bun run openapi" \
  || die "Could not render openapi.json. The frontend step needs it to generate its client."
[[ -f "$BACKEND_DIR/openapi.json" ]] || die "openapi.json was not written."
log_ok "Wrote $BACKEND_DIR/openapi.json ($(jq -r '.paths | keys | length' "$BACKEND_DIR/openapi.json" 2>/dev/null || echo '?') paths)"

# --- data directories ---------------------------------------------------------
for dir in "$PROJECTS_DIR" "$SOURCES_DIR" "$LIBRARY_DIR/agents" "$LIBRARY_DIR/skills" "$LIBRARY_DIR/prompts"; do
  if [[ ! -d "$dir" ]]; then
    as_root install -d -o "$APP_USER" -g "$APP_USER" -m 0755 "$dir"
    log_ok "Created $dir"
  fi
done

# 0700, unlike the others: it holds private keys, and ssh refuses to use a key
# whose directory or file is group- or world-readable.
if [[ ! -d "$SSH_KEYS_DIR" ]]; then
  as_root install -d -o "$APP_USER" -g "$APP_USER" -m 0700 "$SSH_KEYS_DIR"
  log_ok "Created $SSH_KEYS_DIR"
else
  as_root chmod 0700 "$SSH_KEYS_DIR"
fi

# Adopt keys written before SSH_KEYS_DIR was pinned. They went to the home
# directory of whoever the services ran as — /root while that was root — where
# the service account cannot read them, so every private-repo fetch fails.
for legacy in "/root/.ssh/$APP_NAME" "/home/$APP_USER/.ssh/$APP_NAME"; do
  [[ "$legacy" == "$SSH_KEYS_DIR" ]] && continue
  as_root test -d "$legacy" || continue
  moved=0
  while IFS= read -r key; do
    [[ -n "$key" ]] || continue
    base="$(basename "$key")"
    if as_root test -e "$SSH_KEYS_DIR/$base"; then continue; fi
    as_root cp -p "$key" "$SSH_KEYS_DIR/$base"
    moved=$(( moved + 1 ))
  done < <(as_root find "$legacy" -maxdepth 1 -type f 2>/dev/null || true)
  if (( moved > 0 )); then
    log_ok "Adopted $moved key file(s) from $legacy"
  fi
done
as_root chown -R "$APP_USER:$APP_USER" "$SSH_KEYS_DIR"
# ssh rejects a private key that others can read.
as_root find "$SSH_KEYS_DIR" -type f ! -name '*.pub' -exec chmod 0600 {} + 2>/dev/null || true
as_root find "$SSH_KEYS_DIR" -type f -name '*.pub' -exec chmod 0644 {} + 2>/dev/null || true

# 0700, same as SSH_KEYS_DIR but for the opposite direction: this holds
# user-uploaded session data, and nginx (which runs as www-data) has no
# business reading another account's uploads.
if [[ ! -d "$ATTACHMENTS_DIR" ]]; then
  as_root install -d -o "$APP_USER" -g "$APP_USER" -m 0700 "$ATTACHMENTS_DIR"
  log_ok "Created $ATTACHMENTS_DIR"
else
  as_root chmod 0700 "$ATTACHMENTS_DIR"
fi

# 0700 as well: every file in here is a full pg_dump of the database, every
# session transcript and setting included. The worker writes them
# (backend/src/features/backups/) and creates this itself if it has to; made
# here too so ownership and mode are the installer's to set, like the rest.
if [[ ! -d "$BACKUPS_DIR" ]]; then
  as_root install -d -o "$APP_USER" -g "$APP_USER" -m 0700 "$BACKUPS_DIR"
  log_ok "Created $BACKUPS_DIR"
else
  as_root chmod 0700 "$BACKUPS_DIR"
fi

# Advisory only: there is no separate volume and no quota tooling on this
# host, and silently installing either would be a bigger decision than a setup
# step gets to make. All this can safely do is say so when the risky default
# is what actually happened, so the app-level caps (ATTACHMENT_MAX_BYTES and
# friends) are the operator's only limit unless they act on the warning.
attachments_mount="$(df -P "$ATTACHMENTS_DIR" 2>/dev/null | awk 'NR==2 {print $6}')"
pg_datadir=""
if have psql && id -u postgres >/dev/null 2>&1; then
  pg_datadir="$(as_user postgres psql -X -tAc 'show data_directory' 2>/dev/null || true)"
fi
pg_mount="$(df -P "${pg_datadir:-/}" 2>/dev/null | awk 'NR==2 {print $6}')"
if [[ -n "$attachments_mount" && "$attachments_mount" == "$pg_mount" ]]; then
  log_warn "ATTACHMENTS_DIR shares a filesystem with Postgres's data directory (${pg_datadir:-/})."
  log_warn "ATTACHMENT_MAX_BYTES / ATTACHMENTS_SESSION_MAX_BYTES / ATTACHMENTS_TOTAL_MAX_BYTES are"
  log_warn "the only limit on a runaway upload here — mount attachments separately or set an"
  log_warn "XFS/ext4 project quota if the database sharing that disk matters to you."
fi

# Seed example agents, skills and prompts per item, not per library. The old
# gate ("seed only when agents/, skills/ AND prompts/ are all empty") meant an
# item added to library.example after someone's very first install could
# never reach a box that already had a library — which by now is every box,
# since this step runs on every `install.sh` and `install.sh --only backend`,
# and a new library.example item ships after the initial install, not before
# it. See backend/src/library/idea-prompt.ts:27, which documents the same gap
# and works around it with a code-level fallback — an option available to a
# singleton prompt loaded by one call site, not to a library item that has to
# be listable and assignable in the UI like any operator-authored one.
#
# Per item, "never overwrite" still means what it always did: nothing already
# present in $LIBRARY_DIR is touched, so an operator's edits are safe. What
# changes is the granularity — an existing agents/foo.md no longer blocks a
# brand-new skills/browser/ from being seeded alongside it.
#
# Accepted cost, stated plainly: an item an operator deliberately deleted
# reappears on the next `install.sh --only backend`, because "absent because
# never seeded" and "absent because deleted on purpose" look identical on
# disk. That trade is what makes new shipped skills reach existing boxes at
# all; the $LIBRARY_DIR git init below at least makes the reappearance visible
# as a diff instead of a silent surprise.
seeded=0
if [[ -d "$REPO_ROOT/library.example" ]]; then
  # agents/<name>.md and prompts/<name>.md are single files; skills/<name>/ is
  # copied whole (`cp -a`, not just the *.md), because a skill's SKILL.md is
  # routinely accompanied by sibling files — scripts, references — the app
  # expects to find alongside it.
  #
  # Globs, not `ls -A`: pathname expansion hands each match to the loop as its
  # own word even when the name has spaces, and — nullglob is not set on
  # purpose, so it's consistent with the rest of this file's style — a
  # missing or empty library.example subdirectory just leaves the pattern
  # unexpanded, which the `-e` check below skips over without erroring.
  # A skip is silent by design (see above); this makes a differing skip
  # visible without changing what gets overwritten. There is no way to tell
  # "operator edited this on purpose" apart from "the shipped file moved on
  # since this was seeded" — both just look like dest exists and its content
  # differs — so this warns either way rather than guessing which one it is.
  for src in "$REPO_ROOT/library.example/agents/"*.md; do
    [[ -e "$src" ]] || continue
    dest="$LIBRARY_DIR/agents/$(basename "$src")"
    if [[ -e "$dest" ]]; then
      diff -q "$src" "$dest" >/dev/null 2>&1 \
        || log_warn "$dest differs from the shipped version (not overwritten) — diff against $src"
      continue
    fi
    as_root cp -a "$src" "$dest" && seeded=$(( seeded + 1 ))
  done
  for src in "$REPO_ROOT/library.example/skills/"*/; do
    [[ -e "$src" ]] || continue
    dest="$LIBRARY_DIR/skills/$(basename "$src")"
    if [[ -e "$dest" ]]; then
      diff -rq "$src" "$dest" >/dev/null 2>&1 \
        || log_warn "$dest differs from the shipped version (not overwritten) — diff against $src"
      continue
    fi
    as_root cp -a "$src" "$dest" && seeded=$(( seeded + 1 ))
  done
  for src in "$REPO_ROOT/library.example/prompts/"*.md; do
    [[ -e "$src" ]] || continue
    dest="$LIBRARY_DIR/prompts/$(basename "$src")"
    if [[ -e "$dest" ]]; then
      diff -q "$src" "$dest" >/dev/null 2>&1 \
        || log_warn "$dest differs from the shipped version (not overwritten) — diff against $src"
      continue
    fi
    as_root cp -a "$src" "$dest" && seeded=$(( seeded + 1 ))
  done

  if (( seeded > 0 )); then
    as_root chown -R "$APP_USER:$APP_USER" "$LIBRARY_DIR"
    log_ok "Seeded $seeded new item(s) into $LIBRARY_DIR from library.example"
  else
    log_debug "Nothing new in library.example to seed into $LIBRARY_DIR"
  fi
fi

# The library is worth versioning: agent prompts are the part you iterate on.
if [[ ! -d "$LIBRARY_DIR/.git" ]]; then
  if run_as_app bash -c "cd '$LIBRARY_DIR' && git init -q -b main" 2>/dev/null; then
    log_ok "Initialised $LIBRARY_DIR as a git repo (your prompts get history)"
  else
    log_warn "Could not git-init $LIBRARY_DIR; not fatal."
  fi
fi

# --- environment --------------------------------------------------------------
env_set "$ENV_FILE" BACKEND_HOST "$BACKEND_HOST"
env_set "$ENV_FILE" BACKEND_PORT "$BACKEND_PORT"
env_set "$ENV_FILE" PROJECTS_DIR "$PROJECTS_DIR"
env_set "$ENV_FILE" LIBRARY_DIR  "$LIBRARY_DIR"
env_set "$ENV_FILE" SOURCES_DIR  "$SOURCES_DIR"
env_set "$ENV_FILE" SSH_KEYS_DIR "$SSH_KEYS_DIR"
env_set "$ENV_FILE" ATTACHMENTS_DIR "$ATTACHMENTS_DIR"
env_set "$ENV_FILE" BACKUPS_DIR "$BACKUPS_DIR"

# WORKER_CONCURRENCY is empty by default now (config.sh) — derive it from RAM
# rather than write nothing. Nothing is not a fallback: an empty value here
# becomes `WORKER_CONCURRENCY=` in .env, z.coerce.number() in backend/src/env.ts
# turns that into 0, `.positive()` rejects it, and the backend refuses to boot.
#
# clamp(floor(MemTotal_MB / CLAUDE_CODE_MIN_RAM_MB), 2, 8):
#   floor 2, not 1 — the raw arithmetic gives 1 on a 4GB box, and 1 is the bug
#   this whole change exists to fix. Two sessions competing for RAM on a small
#   box degrade to throttling, or at worst a SIGKILL the worker already
#   detects and resumes from (see the kill/recover path in
#   session-run.worker.ts around the `processKill` check); a session silently
#   blocked behind another project's turn is indistinguishable from a hang.
#   The recoverable failure wins.
#   cap 8 — backend/src/db/client.ts opens the worker's Postgres pool at
#   `max: 10`, shared with the project-setup worker (concurrency 2) and the gc
#   worker (concurrency 1). Past ~8 the pool, not RAM, is what actually caps
#   concurrent turns; raise the pool before raising this further.
if [[ -z "$WORKER_CONCURRENCY" ]]; then
  ram_mb=0
  [[ -r /proc/meminfo ]] && ram_mb=$(( $(awk '/MemTotal/ {print $2; exit}' /proc/meminfo) / 1024 ))
  if (( ram_mb > 0 )); then
    WORKER_CONCURRENCY=$(( ram_mb / CLAUDE_CODE_MIN_RAM_MB ))
    (( WORKER_CONCURRENCY < 2 )) && WORKER_CONCURRENCY=2
    (( WORKER_CONCURRENCY > 8 )) && WORKER_CONCURRENCY=8
    log_info "Worker concurrency: ${WORKER_CONCURRENCY} (from ${ram_mb}MB RAM, ${CLAUDE_CODE_MIN_RAM_MB}MB/session, floor 2 / cap 8)"
  else
    # /proc/meminfo could not be read — some sandboxes hide it. Land on the
    # floor rather than leave this empty: a conservative concurrency throttles
    # under load, an empty one stops the backend from starting at all.
    WORKER_CONCURRENCY=2
    log_warn "Could not read /proc/meminfo; defaulting WORKER_CONCURRENCY=2"
  fi
fi

env_set "$ENV_FILE" WORKER_CONCURRENCY "$WORKER_CONCURRENCY"
env_fix_owner "$ENV_FILE"

# --- migrations ---------------------------------------------------------------
db_url="$(env_get "$ENV_FILE" DATABASE_URL || true)"
if [[ -z "$db_url" ]]; then
  die "No DATABASE_URL in $ENV_FILE. Run: $INSTALL_SH --only postgres"
fi

# --- drain --------------------------------------------------------------------
# Everything above only prepared files and left the running services alone.
# From here the install changes what they run on, so stop the worker starting
# new turns and let the running ones finish: the restart below then cuts
# nothing short. Owner and reason are the updater's when it started this run
# (it began the drain itself, and ends it), otherwise this run's own, which
# install.sh's exit trap also releases if a later step dies. Bounded by
# NODE_DRAIN_TIMEOUT: on expiry it restarts anyway. NODE_DRAIN=0 skips all of it.
update_status '.phase = "waiting_for_turns"'
node_drain_begin
node_drain_wait

# --- migrations ---------------------------------------------------------------
# The point of no return for a rollback: the schema may change from here on, and
# only the old code, which the checkout is about to stop being, understands the
# old schema. The updater reads pastMigration to choose between rolling the
# checkout back and reporting a failed update.
update_status '.phase = "migrating" | .pastMigration = true'
log_info "Applying database migrations"
run_as_app bash -c "cd '$BACKEND_DIR' && DATABASE_URL='$db_url' bun run db:migrate" \
  || die "Migrations failed. Check: journalctl -u ${APP_NAME}-api -n 50"
log_ok "Migrations applied"

# Records "an install/update just ran" for the frontend's "What's new" screen
# (backend/src/mark-install.ts, backend/src/features/whats-new/). Run the same
# way migrations just were — as the app user, with only DATABASE_URL set — and
# deliberately never fatal: this is a cosmetic feature, and an operator must
# never lose a real install over it failing. mark-install.ts itself reports
# the version it recorded, so a failure here still names what, if anything,
# the API will report once it is back up.
if run_as_app bash -c "cd '$BACKEND_DIR' && DATABASE_URL='$db_url' bun run mark-install"; then
  installed_version="$(jq -r '.version' "$BACKEND_DIR/package.json" 2>/dev/null || echo '?')"
  log_ok "Recorded install $installed_version for the What's new screen"
else
  log_warn "Could not record this install for the What's new screen (not fatal)."
fi

# --- services -----------------------------------------------------------------
if ! has_systemd; then
  log_warn "systemd unavailable; not installing services."
  log_warn "Start them yourself:  cd $BACKEND_DIR && bun run start  /  bun run start:worker  /  bun run start:telegram"
  exit 0
fi

write_unit() {
  local name="$1" description="$2" exec_cmd="$3" extra="${4:-}"
  local unit="${SYSTEMD_UNIT_DIR}/${name}.service"
  local tmp; tmp="$(mktemp)"
  cat >"$tmp" <<UNIT
# Managed by ${APP_NAME}'s installer (scripts/68-setup-backend.sh).
[Unit]
Description=${description}
After=network-online.target postgresql.service redis-server.service
Wants=network-online.target
Requires=postgresql.service redis-server.service

[Service]
Type=simple
User=${APP_USER}
WorkingDirectory=${BACKEND_DIR}
EnvironmentFile=-${ENV_FILE}
Environment=NODE_ENV=production
ExecStart=${exec_cmd}
Restart=always
RestartSec=3

# A process this service *started* is not this service's health.
#
# systemd's OOMPolicy defaults to 'stop', which means: if the kernel OOM-kills
# anything anywhere in this unit's cgroup, terminate the entire unit. For the
# worker that cgroup contains every agent, every 'claude' process and every
# command an agent runs — so a test suite that exhausted the machine took down
# the worker, the agent driving it and the session with them. What the operator
# saw was "Claude Code process exited with code 143" (143 is SIGTERM, from
# systemd) four times in an hour, on four sessions that had done nothing wrong.
#
# 'continue' leaves the kill where it belongs: one failed command, which the
# agent sees as a non-zero exit and can work around.
OOMPolicy=continue
${extra}
NoNewPrivileges=true
PrivateTmp=true

StandardOutput=journal
StandardError=journal
SyslogIdentifier=${name}

[Install]
WantedBy=multi-user.target
UNIT
  as_root install -m 0644 "$tmp" "$unit"
  rm -f "$tmp"
  log_ok "Wrote $unit"
}

bun_bin="$(command -v bun)"

write_unit "${APP_NAME}-api" "${APP_NAME} API (Hono)" "$bun_bin src/index.ts"

# A soft ceiling on everything the worker's cgroup uses, agents and their
# commands included. Defaults to 80% (config.sh), not off: WORKER_CONCURRENCY
# is now derived and can run up to 8 sessions at once instead of the pinned 1
# that used to make this guard mostly academic, so there is real headroom to
# protect. MemoryHigh does not kill — over it the kernel throttles the cgroup
# and reclaims from it — so on a box with swap the agent slows down instead of
# the OOM killer choosing a victim elsewhere on the machine. postgres is a
# plausible victim, and losing it costs far more than a slow test run.
#
# Validated here rather than left to systemd. An unparseable value is not an
# error to systemd: it logs "Invalid memory limit, ignoring" into the journal
# and starts the unit with no cap at all, so an operator who wrote `3 GB` would
# be told by this installer that a cap was applied and have none.
worker_extra=""
if [[ -n "$WORKER_MEMORY_HIGH" ]]; then
  if [[ "$WORKER_MEMORY_HIGH" =~ ^([0-9]+(\.[0-9]+)?[KMGTPE]?|[0-9]+(\.[0-9]+)?%|infinity)$ ]]; then
    worker_extra="MemoryHigh=${WORKER_MEMORY_HIGH}"
    log_info "Worker memory soft cap: MemoryHigh=${WORKER_MEMORY_HIGH}"
  else
    log_warn "WORKER_MEMORY_HIGH='$WORKER_MEMORY_HIGH' is not a systemd size (e.g. 3G, 80%, infinity); ignoring."
  fi
fi

# The worker runs agents, which need a Claude credential and a writable home for
# ~/.claude. ProtectHome would break both, so it is deliberately not set here.
write_unit "${APP_NAME}-worker" "${APP_NAME} worker (Claude sessions, project setup)" \
  "$bun_bin src/worker.ts" "$worker_extra"

# The Telegram bot: a small process of its own, so none of the worker's cgroup
# memory settings apply — it runs no agents. It uses outbound long polling only,
# so nothing is listened on or exposed. Like the worker it creates sessions that
# run git with the keys under ~/.ssh and writes attachments to disk, so
# ProtectHome / ProtectSystem are deliberately not set here either.
#
# Always enabled, even before anyone has configured it: the token, the allowlist
# and the on/off switch live in the database (System -> Telegram in the UI), not
# in this unit, so the process has to be there to notice when they appear.
write_unit "${APP_NAME}-telegram" "${APP_NAME} Telegram bot (long polling)" \
  "$bun_bin src/telegram.ts"

update_status '.phase = "restarting"'
as_root systemctl daemon-reload
svc_enable_now "${APP_NAME}-api"
svc_enable_now "${APP_NAME}-worker"
svc_enable_now "${APP_NAME}-telegram"
svc_restart "${APP_NAME}-api"
# The only unit that runs agent turns. The drain above already emptied it, so
# this is normally immediate; it waits again (and only up to the same limit) if
# a turn started anyway, e.g. because the drain could not be begun.
svc_restart_drained "${APP_NAME}-worker"
svc_restart "${APP_NAME}-telegram"

# --- verify -------------------------------------------------------------------
for _ in $(seq 1 25); do
  if curl -fsS -o /dev/null --max-time 2 "http://${BACKEND_HOST}:${BACKEND_PORT}/api/health" 2>/dev/null; then
    log_ok "API responding on http://${BACKEND_HOST}:${BACKEND_PORT}/api/health"
    if ! curl -fsS --max-time 2 "http://${BACKEND_HOST}:${BACKEND_PORT}/api/health" 2>/dev/null \
         | grep -q '"claudeCredential":true'; then
      log_warn "No Claude credential yet — the API runs but agents cannot."
      log_warn "See 'Authenticating on a headless server' in the README."
    fi
    update_status '.phase = "verifying"'
    # Queued turns start on the new code now. A drain the updater began is the
    # updater's to end; node_drain_end leaves that alone.
    node_drain_end
    log_ok "Backend ready"
    exit 0
  fi
  sleep 0.4
done

log_error "API started but did not answer on ${BACKEND_HOST}:${BACKEND_PORT}."
log_error "Check: journalctl -u ${APP_NAME}-api -n 50 --no-pager"
die "Backend is not serving."
