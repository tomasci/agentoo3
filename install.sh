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
#   ./install.sh --role node --list # preview what a node install would run
#
# --role hub|node|both (or INSTALL_ROLE) says which part of the system this box
# runs; see docs/hub-and-nodes-plan.md. Each step in the table below is tagged
# with the roles that run it. This release installs only "both": hub and node
# are previewed with --list and --dry-run, and a real run of either is refused
# before anything happens.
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
# name : script : roles : description
#
# roles is the comma list of roles whose install runs the step: hub, node, or
# hub,node for a step both need. "both" runs every step. The step scripts that
# only one role needs also call step_requires_role (lib/common.sh) on their
# first line, so a standalone run on a box of the other role does nothing; keep
# the two in step (tests/install-roles.test.ts checks that they are).
STEPS=(
  "preflight:00-preflight.sh:hub,node:Validate the host"
  "upgrade:10-system-upgrade.sh:hub,node:apt update && full-upgrade"
  "swap:15-configure-swap.sh:hub,node:Swapfile, so a memory spike is slow not fatal"
  "utils:20-install-utils.sh:hub,node:Base utilities (curl, wget, git, build tools...)"
  "python:30-install-python.sh:node:Python 3 + venv + uv"
  "node:40-install-node.sh:node:Node.js LTS + npm"
  "bun:50-install-bun.sh:hub,node:Bun (latest stable)"
  "claude:55-install-claude-code.sh:node:Claude Code CLI"
  "playwright:57-install-playwright.sh:node:Playwright MCP server (browser skill), chromium only"
  "postgres:60-install-postgres.sh:hub,node:PostgreSQL + role/database (+ pgvector)"
  "redis:62-install-redis.sh:node:Redis, localhost-only, password-protected"
  "tailscale:64-install-tailscale.sh:hub,node:Tailscale VPN"
  "docker:65-install-docker.sh:node:Docker Engine + Compose v2, published ports kept off the public internet"
  "nginx:66-install-nginx.sh:hub:nginx reverse proxy on the tailnet"
  "backend:68-setup-backend.sh:node:Backend API + worker + Telegram bot (Hono, Agent SDK)"
  "frontend:70-setup-frontend.sh:hub:Generate the API client, build, run as a service"
  "update:75-setup-updater.sh:hub,node:One-click updates (root updater units)"
  "ufw:80-configure-ufw.sh:hub,node:Firewall rules (runs last)"
  "https:85-configure-https.sh:hub:Optional HTTPS on your own domain (Let's Encrypt via Cloudflare DNS)"
  "summary:90-summary.sh:hub,node:Verify and report"
)

# The description is everything after the third colon, so it may contain colons.
step_name()  { printf '%s' "${1%%:*}"; }
step_file()  { local r="${1#*:}"; printf '%s' "${r%%:*}"; }
step_roles() { local r="${1#*:*:}"; printf '%s' "${r%%:*}"; }
step_descr() { printf '%s' "${1#*:*:*:}"; }

# A step added in the old three-field format would be read with its description
# as its roles and never run, quietly; fail at once instead.
for _s in "${STEPS[@]}"; do
  [[ "$(step_roles "$_s")" =~ ^(hub|node)(,(hub|node))*$ ]] \
    || die "install.sh: STEPS entry '$(step_name "$_s")' is not name:script:roles:description, with roles a comma list of hub and node."
done
unset _s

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
VERBOSE=0; ASSUME_YES=0; RESUME=0; LIST=0
ONLY=""; SKIP=""; FROM=""

# An untrusted value, quoted and cut short, for an error message: a step name or
# an option typed (or a role hand-edited into settings.env) with an escape
# sequence in it must not reach the terminal or the log as one. Values that may
# be secrets (--hub, --role) are not passed through this: they are not shown.
shown() { printf '%q' "${1:0:80}"; }

usage() {
  cat >&2 <<TXT
${C_BOLD}install.sh${C_RESET} — prepare an Ubuntu server for ${APP_NAME}

${C_BOLD}Usage:${C_RESET}
  $INSTALL_SH [options]

${C_BOLD}Options:${C_RESET}
  -l, --list              List the steps (and the roles that run them) and exit
  -n, --dry-run           Show what would run without changing anything
  -y, --yes               Never prompt
  -v, --verbose           Echo every command
      --only  a,b         Run only these steps
      --skip  a,b         Run everything except these steps
      --from  step        Start at this step and run the rest
      --role  hub|node|both  Which part of the system this box runs (default both, remembered).
                          This release installs only both; --list and --dry-run preview the others
      --hub   address     Where a node finds its hub: a host name, an IP or an http(s):// URL (node role only)
      --resume            Skip steps already recorded as complete
      --no-upgrade        Shorthand for --skip upgrade
  -h, --help              This text

${C_BOLD}Environment overrides${C_RESET} (see scripts/lib/config.sh):
  INSTALL_ROLE=node       Same as --role
  HUB_URL=hub.example     Same as --hub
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

# One row per step, "  name  roles  description": install-https.test.ts and
# install-repo-root.test.ts read the name off the first column. Steps the
# current role does not run are dimmed and marked. Nothing else in here starts
# with two spaces, or it would read as a step.
list_steps() {
  local s name roles
  printf '\n%sSteps:%s %s(role: %s)%s\n' "$C_BOLD" "$C_RESET" "$C_DIM" "$INSTALL_ROLE" "$C_RESET" >&2
  for s in "${STEPS[@]}"; do
    name="$(step_name "$s")"
    roles="$(step_roles "$s")"
    if role_runs "$INSTALL_ROLE" "$roles"; then
      printf '  %s%-10s%s %-9s %s\n' "$C_CYN" "$name" "$C_RESET" "$roles" "$(step_descr "$s")" >&2
    else
      printf '  %s%-10s %-9s %s  (not in the %s role)%s\n' \
        "$C_DIM" "$name" "$roles" "$(step_descr "$s")" "$INSTALL_ROLE" "$C_RESET" >&2
    fi
  done
  if [[ "$INSTALL_ROLE" != both ]]; then
    printf '\nA %s install skips the steps marked "not in the %s role". This release installs only --role both;\n--list and --dry-run preview the other roles.\n' \
      "$INSTALL_ROLE" "$INSTALL_ROLE" >&2
  fi
  printf '\n' >&2
}

while (( $# )); do
  case "$1" in
    -l|--list)    LIST=1 ;;
    -n|--dry-run) DRY_RUN=1 ;;
    -y|--yes)     ASSUME_YES=1 ;;
    -v|--verbose) VERBOSE=1 ;;
    --only)       ONLY="${2:?--only needs a comma-separated list}"; shift ;;
    --skip)       SKIP="${2:?--skip needs a comma-separated list}"; shift ;;
    --from)       FROM="${2:?--from needs a step name}"; shift ;;
    --role)       (( $# >= 2 )) || { log_error "--role needs hub, node or both."; exit 2; }
                  INSTALL_ROLE="$2"; INSTALL_ROLE_EXPLICIT=1; shift ;;
    --role=*)     INSTALL_ROLE="${1#--role=}"; INSTALL_ROLE_EXPLICIT=1 ;;
    --hub)        (( $# >= 2 )) || { log_error "--hub needs a host name, an IP address or an http(s):// URL."; exit 2; }
                  HUB_URL="$2"; HUB_URL_EXPLICIT=1; shift ;;
    --hub=*)      HUB_URL="${1#--hub=}"; HUB_URL_EXPLICIT=1 ;;
    --resume)     RESUME=1 ;;
    --no-upgrade) SKIP="${SKIP:+$SKIP,}upgrade" ;;
    -h|--help)    usage; exit 0 ;;
    # Never the text after an "=", and never a bare word: either may be a value
    # an operator meant for another option, a --hub URL with a password in it
    # for one, and this line goes to the terminal and to install.log.
    -*=*)         log_error "Unknown option: $(shown "${1%%=*}") (only --role and --hub take their value as --name=value; give the others a space)"
                  usage; exit 2 ;;
    -*)           log_error "Unknown option: $(shown "$1")"; usage; exit 2 ;;
    *)            log_error "Unexpected argument (not shown): options start with -"; usage; exit 2 ;;
  esac
  shift
done

# ------------------------------------------------------------------ role ----
# Which part of the system this box runs. --role (or INSTALL_ROLE) wins, then
# the role the last real run remembered, then both. Never asked about: the one
# question this installer may ask comes at the very end (85-configure-https.sh).
stored_role="$(setting_recall INSTALL_ROLE || true)"
if [[ -n "$stored_role" ]] && ! role_valid "$stored_role"; then
  die "INSTALL_ROLE=$(shown "$stored_role") in $SETTINGS_FILE is not hub, node or both. Fix or remove that line and run again."
fi
if [[ -n "$INSTALL_ROLE_EXPLICIT" ]]; then
  if ! role_valid "$INSTALL_ROLE"; then
    log_error "Unknown role (from --role or INSTALL_ROLE; the value is not shown). Use hub, node or both."
    exit 2
  fi
else
  sticky_recall INSTALL_ROLE
fi

# --hub is for nodes. Checked wherever it came from, so a bad value fails here
# rather than in whatever reads it later; it is only used, previewed and
# remembered for a node. The value is not echoed back: one that was refused for
# carrying user:password@ would put the password in the log.
if [[ -n "$HUB_URL_EXPLICIT" ]] && ! hub_address_valid "$HUB_URL"; then
  log_error "Invalid hub address: use a host name, an IP address or an http(s):// URL, with an optional :port and no spaces, credentials or path."
  exit 2
fi
if [[ "$INSTALL_ROLE" == node ]]; then
  if [[ -z "$HUB_URL_EXPLICIT" ]]; then
    _stored_hub="$(setting_recall HUB_URL || true)"
    if [[ -n "$_stored_hub" ]] && ! hub_address_valid "$_stored_hub"; then
      die "The hub address remembered in $SETTINGS_FILE is not valid. Pass --hub with a host name, an IP address or an http(s):// URL."
    fi
    sticky_recall HUB_URL
  fi
else
  [[ -z "$HUB_URL_EXPLICIT" ]] || log_warn "--hub only applies to the node role; ignoring it for role $INSTALL_ROLE."
  HUB_URL=""
fi

export DRY_RUN VERBOSE ASSUME_YES LOG_FILE LOG_DIR STATE_DIR INSTALL_ROLE

# After the role, so the list can mark what the role leaves out; before the
# step-name checks, so --list never fails on the other options.
if (( LIST )); then list_steps; exit 0; fi

# The release gate. The hub does not exist yet, so a real run of hub or node
# would install half a system. --list and --dry-run preview them; a real run
# stops here, before the step names are even checked, the lock is taken or
# anything is written.
# AGENTOO_TEST_ALLOW_UNRELEASED_ROLE=1 is a TEST SEAM, not a feature: it lets
# tests/install-roles.test.ts run the sandboxed stub steps of another role
# through the real run path. The release that ships the hub deletes this gate.
if (( ! DRY_RUN )) && [[ "$INSTALL_ROLE" != both && "${AGENTOO_TEST_ALLOW_UNRELEASED_ROLE:-}" != 1 ]]; then
  die "The $INSTALL_ROLE role cannot be installed yet: it arrives with the hub/node split (see docs/hub-and-nodes-plan.md), and this release installs --role both. --list and --dry-run with --role $INSTALL_ROLE show what it will contain. Nothing was done."
fi

# Validate the step names the user gave us, so a typo fails immediately
# instead of silently running nothing.
known_step() {
  local s
  for s in "${STEPS[@]}"; do [[ "$(step_name "$s")" == "$1" ]] && return 0; done
  return 1
}
for n in ${ONLY//,/ } ${SKIP//,/ } $FROM; do
  known_step "$n" || die "Unknown step '$(shown "$n")'. Try --list."
done
# --only names the steps to run, so one this role does not run is as much a
# mistake as a typo. --skip of such a step is a no-op, and --from may start at
# one (it only marks a position).
for n in ${ONLY//,/ }; do
  for _s in "${STEPS[@]}"; do
    [[ "$(step_name "$_s")" == "$n" ]] || continue
    role_runs "$INSTALL_ROLE" "$(step_roles "$_s")" \
      || die "Step '$n' is not part of the $INSTALL_ROLE role (it belongs to: $(step_roles "$_s")). Try --list --role $INSTALL_ROLE."
  done
done
unset _s

# A box keeps its role: the same one again, or hub -> both (a hub taking on the
# primary node). Any other move would leave the old role's services and data
# behind with nothing managing them. A dry run only warns: it is how a role is
# previewed on a box that already has another.
role_change_allowed() { [[ -z "$1" || "$1" == "$2" || ( "$1" == hub && "$2" == both ) ]]; }
if ! role_change_allowed "$stored_role" "$INSTALL_ROLE"; then
  _msg="This box's role is '$stored_role' (remembered in $SETTINGS_FILE) and cannot be changed to '$INSTALL_ROLE'; only the same role, or hub -> both, is allowed."
  if (( DRY_RUN )); then
    log_warn "A real run would refuse this: $_msg"
  else
    die "$_msg Nothing was done."
  fi
  unset _msg
fi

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

# Remembered now, at the start of a real run and not when it finishes, so a run
# that fails part-way and is resumed (--from, or the updater later) keeps its
# role. A dry run remembers nothing.
if (( ! DRY_RUN )); then
  setting_remember INSTALL_ROLE "$INSTALL_ROLE"
  if [[ "$INSTALL_ROLE" == node && -n "$HUB_URL" ]]; then
    setting_remember HUB_URL "$HUB_URL"
  fi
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
  printf '  %srole%s %s' "$C_DIM" "$C_RESET" "$INSTALL_ROLE" >&2
  if [[ "$INSTALL_ROLE" == node && -n "$HUB_URL" ]]; then
    printf '   %shub%s %s' "$C_DIM" "$C_RESET" "$HUB_URL" >&2
  fi
  printf '\n' >&2
  (( DRY_RUN )) && printf '  %sDRY RUN — nothing will be changed%s\n' "$C_YLW" "$C_RESET" >&2
  if (( DRY_RUN )) && [[ "$INSTALL_ROLE" != both ]]; then
    printf '  %sPreview of the %s role: this release installs only --role both%s\n' "$C_YLW" "$INSTALL_ROLE" "$C_RESET" >&2
  fi
  [[ "${AGENTOO_UPDATE_RUN:-0}" == "1" ]] \
    && printf '  %sstarted by the one-click updater (non-interactive)%s\n' "$C_DIM" "$C_RESET" >&2
  printf '\n' >&2
}

banner
started_at=$SECONDS
ran=0 skipped=0 out_of_role=0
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
  # After --from has been looked at, so --from can name a step this role skips.
  if ! role_runs "$INSTALL_ROLE" "$(step_roles "$entry")"; then
    log_info "Skipping '$name' (not part of the $INSTALL_ROLE role)"; out_of_role=$(( out_of_role + 1 )); continue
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
role_note=""
if (( out_of_role )); then role_note=", $out_of_role outside the $INSTALL_ROLE role"; fi
log_ok "Done in ${elapsed}s — $ran step(s) run, $skipped skipped${role_note}."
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
