#!/usr/bin/env bash
#
#   install.sh — prepare an Ubuntu server to run this system.
#
# Idempotent: safe to re-run. Each step is a standalone script under scripts/
# and can also be invoked on its own.
#
#   ./install.sh                    # everything
#   ./install.sh --list             # show the steps
#   ./install.sh --dry-run          # print what would happen
#   ./install.sh --skip upgrade     # skip the (slow) full-upgrade
#   ./install.sh --only node,bun    # just those steps
#   ./install.sh --from python      # resume from a step onwards
#
# Can be run through a symlink (`ln -s /opt/agentoo/install.sh /usr/local/bin/agentoo`):
# the checkout is found from where the file really lives. AGENTOO_REPO_ROOT
# overrides that, for a test or for a copy of this file kept elsewhere.
#
# The one-click updater (scripts/update/agentoo-update) runs this file too, with
# AGENTOO_UPDATE_RUN=1 (it already holds the install lock, so this run must not
# take it again), AGENTOO_UPDATE_STATUS (the status.json to report progress
# to), AGENTOO_DRAIN_OWNER (the node drain it began, which it also ends) and
# AGENTOO_UPDATE_PROTOCOL=1 (reserved: lets a future installer tell which
# contract the updater that started it speaks).

set -Eeuo pipefail

# Resolve symlinks before taking the directory: dirname of an unresolved
# /usr/local/bin/agentoo is /usr/local/bin, and `. /usr/local/bin/scripts/lib/
# common.sh` is where this used to die.
_self="$(readlink -f -- "${BASH_SOURCE[0]}")"
REPO_ROOT="$(cd -- "${AGENTOO_REPO_ROOT:-$(dirname -- "$_self")}" 2>/dev/null && pwd)" || REPO_ROOT=""
if [[ -z "$REPO_ROOT" || ! -f "$REPO_ROOT/scripts/lib/common.sh" ]]; then
  printf 'ERROR %s has no scripts/lib/common.sh; AGENTOO_REPO_ROOT must point at an agentoo checkout.\n' \
    "${AGENTOO_REPO_ROOT:-$(dirname -- "$_self")}" >&2
  exit 1
fi
export REPO_ROOT

# shellcheck source=scripts/lib/common.sh
. "$REPO_ROOT/scripts/lib/common.sh"
# shellcheck source=scripts/lib/config.sh
. "$REPO_ROOT/scripts/lib/config.sh"

# ------------------------------------------------------------------ steps ----
# name : script : description
STEPS=(
  "preflight:00-preflight.sh:Validate the host"
  "upgrade:10-system-upgrade.sh:apt update && full-upgrade"
  "swap:15-configure-swap.sh:Swapfile, so a memory spike is slow not fatal"
  "utils:20-install-utils.sh:Base utilities (curl, wget, git, build tools...)"
  "python:30-install-python.sh:Python 3 + venv + uv"
  "node:40-install-node.sh:Node.js LTS + npm"
  "bun:50-install-bun.sh:Bun (latest stable)"
  "claude:55-install-claude-code.sh:Claude Code CLI"
  "playwright:57-install-playwright.sh:Playwright MCP server (browser skill), chromium only"
  "postgres:60-install-postgres.sh:PostgreSQL + role/database (+ pgvector)"
  "redis:62-install-redis.sh:Redis, localhost-only, password-protected"
  "tailscale:64-install-tailscale.sh:Tailscale VPN"
  "docker:65-install-docker.sh:Docker Engine + Compose v2, published ports kept off the public internet"
  "nginx:66-install-nginx.sh:nginx reverse proxy on the tailnet"
  "backend:68-setup-backend.sh:Backend API + worker + Telegram bot (Hono, Agent SDK)"
  "frontend:70-setup-frontend.sh:Generate the API client, build, run as a service"
  "update:75-setup-updater.sh:One-click updates (root updater units)"
  "ufw:80-configure-ufw.sh:Firewall rules (runs last)"
  "https:85-configure-https.sh:Optional HTTPS on your own domain (Let's Encrypt via Cloudflare DNS)"
  "summary:90-summary.sh:Verify and report"
)

step_name()  { printf '%s' "${1%%:*}"; }
step_file()  { local r="${1#*:}"; printf '%s' "${r%%:*}"; }
step_descr() { printf '%s' "${1##*:}"; }

# ------------------------------------------------------------------- args ----
# DRY_RUN=1 in the environment is honoured, like --dry-run: every step script
# already treats it as one when run on its own, and a dry run that silently runs
# for real because it arrived as a variable instead of a flag is the worst way
# for this to be wrong. For the same reason nothing but 1 (on), 0 or nothing
# (off) is accepted: DRY_RUN=yes or =true would otherwise be read as "off" and
# change the machine, which is exactly what whoever typed it did not want.
case "${DRY_RUN:-}" in
  ''|0) DRY_RUN=0 ;;
  1) ;;
  *) die "DRY_RUN must be 1 (a dry run), 0 or empty (a real run); got '${DRY_RUN}'. Nothing was done." ;;
esac
VERBOSE=0; ASSUME_YES=0; RESUME=0
ONLY=""; SKIP=""; FROM=""

usage() {
  cat >&2 <<TXT
${C_BOLD}install.sh${C_RESET} — prepare an Ubuntu server for ${APP_NAME}

${C_BOLD}Usage:${C_RESET}
  $INSTALL_SH [options]

${C_BOLD}Options:${C_RESET}
  -l, --list              List the steps and exit
  -n, --dry-run           Show what would run without changing anything
  -y, --yes               Never prompt
  -v, --verbose           Echo every command
      --only  a,b         Run only these steps
      --skip  a,b         Run everything except these steps
      --from  step        Start at this step and run the rest
      --resume            Skip steps already recorded as complete
      --no-upgrade        Shorthand for --skip upgrade
  -h, --help              This text

${C_BOLD}Environment overrides${C_RESET} (see scripts/lib/config.sh):
  NODE_MAJOR=22           Pin the Node major version
  BUN_VERSION=1.1.38      Pin Bun instead of tracking latest
  INSTALL_UV=0            Skip the uv install
  CLAUDE_CODE_CHANNEL=latest  Track every Claude Code release
  SWAP_ENABLE=0           Do not create a swapfile
  SWAP_SIZE_MB=4096       Pin the swapfile size instead of deriving it from RAM
  WORKER_MEMORY_HIGH=3G   Soft memory ceiling for the worker and its agents
  TAILSCALE_AUTHKEY=...   Join the tailnet unattended
  DOCKER_ENABLE=0         Skip installing Docker (never uninstalls it)
  NGINX_DOMAIN=x.com      Override the auto-detected MagicDNS server_name
  UFW_TAILSCALE_ONLY=1    Move SSH behind the VPN (Tailscale must be up)
  HTTPS_DOMAIN=x.com      Serve HTTPS on your own domain (via Let's Encrypt); "none" disables it
  HTTPS_EMAIL=you@x.com   Let's Encrypt account email
  CLOUDFLARE_API_TOKEN=…  Zone -> DNS -> Edit token for that domain's zone (stored root-only 0600, not in settings.env)
  NODE_DRAIN=0            Restart the worker at once instead of letting running turns finish first
  NODE_DRAIN_TIMEOUT=900  Seconds to wait for running turns before restarting anyway (default 1800)
  UPDATE_ENABLE=0         Turn the web UI's one-click updates off
  UPDATE_REPO_URL=…       Where updates come from (default: this checkout's origin)
  UPDATE_BRANCH=main      Which branch updates follow (default: this checkout's branch)
  UPDATE_GITHUB_TOKEN=…   Token for a private https://github.com repo (stored root-only 0600, not in settings.env)
  UPDATE_GIT_SSH_COMMAND=…  ssh command for an ssh:// or git@host: repo, e.g. "ssh -i /home/agentoo/.ssh/deploy_key" (stored root-only 0600)
TXT
}

list_steps() {
  printf '\n%sSteps:%s\n' "$C_BOLD" "$C_RESET" >&2
  local s
  for s in "${STEPS[@]}"; do
    printf '  %s%-10s%s %s\n' "$C_CYN" "$(step_name "$s")" "$C_RESET" "$(step_descr "$s")" >&2
  done
  printf '\n' >&2
}

while (( $# )); do
  case "$1" in
    -l|--list)    list_steps; exit 0 ;;
    -n|--dry-run) DRY_RUN=1 ;;
    -y|--yes)     ASSUME_YES=1 ;;
    -v|--verbose) VERBOSE=1 ;;
    --only)       ONLY="${2:?--only needs a comma-separated list}"; shift ;;
    --skip)       SKIP="${2:?--skip needs a comma-separated list}"; shift ;;
    --from)       FROM="${2:?--from needs a step name}"; shift ;;
    --resume)     RESUME=1 ;;
    --no-upgrade) SKIP="${SKIP:+$SKIP,}upgrade" ;;
    -h|--help)    usage; exit 0 ;;
    *)            log_error "Unknown option: $1"; usage; exit 2 ;;
  esac
  shift
done

export DRY_RUN VERBOSE ASSUME_YES LOG_FILE LOG_DIR STATE_DIR

# Validate the step names the user gave us, so a typo fails immediately
# instead of silently running nothing.
known_step() {
  local s
  for s in "${STEPS[@]}"; do [[ "$(step_name "$s")" == "$1" ]] && return 0; done
  return 1
}
for n in ${ONLY//,/ } ${SKIP//,/ } $FROM; do
  known_step "$n" || die "Unknown step '$n'. Try --list."
done

in_csv() { [[ ",$1," == *",$2,"* ]]; }

# ---------------------------------------------------------- one at a time ----
# A manual run and the updater would otherwise rewrite the same files and
# restart the same services under each other. The updater holds this lock for
# its whole run and says so with AGENTOO_UPDATE_RUN=1; taking it again here
# would wait on ourselves forever. A dry run changes nothing, so it neither
# needs the lock nor should queue behind one.
#
# Held on fd 9 and closed for every step (the `9>&-` where steps run): a daemon
# a step happened to leave behind would otherwise inherit the descriptor and
# keep the lock long after this script exited.
#
# The lock is a root-only file (0600) in a root-only directory (0755), by default
# /run/agentoo/install.lock; this and the updater create both, as root, when they
# are missing. The old place, /run/lock, is writable by everyone: any user could
# hold the lock, or create the file first so that root cannot open it. So a root
# run also refuses a lock directory somebody else could write. A run that is not
# root (sudo per command) cannot create or open the file at all, and says so.
take_install_lock() {
  local lock="$INSTALL_LOCK_FILE" dir wait_s
  wait_s="$(num_or INSTALL_LOCK_TIMEOUT "${INSTALL_LOCK_TIMEOUT:-}" 1800)"
  have flock || { log_warn "flock is not installed; not serialising with other installs."; return 0; }
  dir="$(dirname -- "$lock")"
  [[ -d "$dir" ]] || install -d -m 0755 -- "$dir" 2>/dev/null || true
  if (( EUID == 0 )) && { ! dir_private_to_uid "$dir" 0 || [[ -L "$lock" ]]; }; then
    die "Refusing to use the install lock $lock: its directory must be owned by root and writable by nobody else, and the file must not be a symlink. Fix it (chown root:root $dir; chmod 0755 $dir) and run again."
  fi
  [[ -e "$lock" ]] || ( umask 077; : >>"$lock" ) 2>/dev/null || true
  # Append, so opening does not truncate; fall back to read-only, which flock
  # does not mind (a lock file somebody else created can be locked but not written).
  if ! { exec 9>>"$lock"; } 2>/dev/null && ! { exec 9<"$lock"; } 2>/dev/null; then
    log_warn "Cannot open $lock (it is root-only); not serialising with other installs. Run install.sh as root (sudo) to take the lock."
    return 0
  fi
  if ! flock -n 9; then
    log_warn "Another ${APP_NAME} install or update is running (lock: $lock); waiting up to ${wait_s}s for it..."
    flock -w "$wait_s" 9 || die "Still locked after ${wait_s}s. Is another install running? (INSTALL_LOCK_TIMEOUT=<seconds> waits longer.)"
  fi
  log_debug "holding $lock"
}

if (( ! DRY_RUN )) && [[ "${AGENTOO_UPDATE_RUN:-0}" != "1" ]]; then
  take_install_lock
fi

# Every step is its own process, so none of them can tell this one's pid, and a
# drain begun in a step is owned by the run, not by the step that happened to
# begin it.
AGENTOO_INSTALL_PID=$$
export AGENTOO_INSTALL_PID

# Release a node drain this run began (owner install-<this pid>, so only when
# the updater did not hand us its own owner), on any way out: a step that dies
# after the backend step has drained the node must not leave agents paused.
# node_drain_end does nothing for a run that never began one.
#
# No `exit` in here: a trap that finishes leaves the script's own exit status
# alone, whatever ended it.
_install_exit() {
  trap - EXIT
  node_drain_end || true
}
trap _install_exit EXIT

# ------------------------------------------------------------------- run -----
banner() {
  printf '\n%s%s%s\n' "$C_BOLD" "  ${APP_NAME} installer" "$C_RESET" >&2
  printf '  %shost%s %s   %sroot%s %s   %slog%s %s\n' \
    "$C_DIM" "$C_RESET" "$(hostname)" \
    "$C_DIM" "$C_RESET" "$REPO_ROOT" \
    "$C_DIM" "$C_RESET" "$LOG_FILE" >&2
  (( DRY_RUN )) && printf '  %sDRY RUN — nothing will be changed%s\n' "$C_YLW" "$C_RESET" >&2
  [[ "${AGENTOO_UPDATE_RUN:-0}" == "1" ]] \
    && printf '  %sstarted by the one-click updater (non-interactive)%s\n' "$C_DIM" "$C_RESET" >&2
  printf '\n' >&2
}

banner
started_at=$SECONDS
ran=0 skipped=0
reached_from=0
[[ -z "$FROM" ]] && reached_from=1

for entry in "${STEPS[@]}"; do
  name="$(step_name "$entry")"
  file="$(step_file "$entry")"
  descr="$(step_descr "$entry")"
  path="$SCRIPTS_DIR/$file"

  [[ "$name" == "$FROM" ]] && reached_from=1

  if (( ! reached_from )); then
    log_debug "skip $name (before --from $FROM)"; skipped=$(( skipped + 1 )); continue
  fi
  if [[ -n "$ONLY" ]] && ! in_csv "$ONLY" "$name"; then
    log_debug "skip $name (not in --only)"; skipped=$(( skipped + 1 )); continue
  fi
  if [[ -n "$SKIP" ]] && in_csv "$SKIP" "$name"; then
    log_info "Skipping '$name' (--skip)"; skipped=$(( skipped + 1 )); continue
  fi
  if (( RESUME )) && step_is_done "$name"; then
    log_info "Skipping '$name' (already completed; --resume)"; skipped=$(( skipped + 1 )); continue
  fi

  [[ -f "$path" ]] || die "Missing step script: $path"

  step_started=$SECONDS
  # Under the updater: which step is running, for the UI and for its rollback
  # decision. A no-op otherwise.
  update_status '.step = $s' --arg s "$name"
  if bash "$path" 9>&-; then
    (( DRY_RUN )) || step_mark_done "$name"
    ran=$(( ran + 1 ))
    log_debug "step '$name' took $(( SECONDS - step_started ))s"
  else
    rc=$?
    log_error "Step '$name' ($descr) failed with exit $rc."
    log_error "Fix the cause, then resume with:  $INSTALL_SH --from $name"
    log_error "Full log: $LOG_FILE"
    exit "$rc"
  fi
done

elapsed=$(( SECONDS - started_at ))
printf '\n' >&2
log_ok "Done in ${elapsed}s — $ran step(s) run, $skipped skipped."
(( DRY_RUN )) && log_info "This was a dry run; re-run without --dry-run to apply."

# Record which commit was installed, so the update check can tell "up to date"
# from "the checkout is current but the install never finished". Only for a run
# that did everything: `--only ufw` has not installed this commit, and saying it
# has would hide exactly the case the check exists to catch. The upgrade step is
# the one that may be skipped, because the updater always skips it (OS updates
# stay manual). The updater writes its own record, after it has verified the
# result, so it is not written twice here.
if (( ! DRY_RUN )) && [[ "${AGENTOO_UPDATE_RUN:-0}" != "1" ]]; then
  _skipped_other="${SKIP//upgrade/}"
  _skipped_other="${_skipped_other//,/}"
  if [[ -z "$ONLY" && -z "$FROM" && -z "$_skipped_other" ]] && (( ! RESUME )); then
    record_installed install
  else
    log_debug "partial run; not recording an install"
  fi
fi
exit 0
