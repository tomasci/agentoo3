#!/usr/bin/env bash
# Shared helpers for every installer script.
# Source this file; do not execute it.
#
#   . "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"

[[ -n "${_AGENTOO_COMMON_LOADED:-}" ]] && return 0
_AGENTOO_COMMON_LOADED=1

set -Eeuo pipefail

# ---------------------------------------------------------------- paths ------

_common_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="${REPO_ROOT:-$(cd -- "$_common_dir/../.." && pwd)}"
# shellcheck disable=SC2034  # consumed by install.sh
SCRIPTS_DIR="$REPO_ROOT/scripts"
LOG_DIR="${LOG_DIR:-$REPO_ROOT/logs}"
LOG_FILE="${LOG_FILE:-$LOG_DIR/install.log}"
STATE_DIR="${STATE_DIR:-$REPO_ROOT/.state}"
# Absolute, because the operator's shell is rarely inside the install directory
# — bootstrap.sh clones to /opt/agentoo and they stay in their home dir.
INSTALL_SH="${INSTALL_SH:-$REPO_ROOT/install.sh}"
# Operator choices that must survive a later plain re-run.
SETTINGS_FILE="${SETTINGS_FILE:-$STATE_DIR/settings.env}"

mkdir -p "$LOG_DIR" "$STATE_DIR" 2>/dev/null || true

# --------------------------------------------------------------- colours ----

if [[ -t 2 && "${NO_COLOR:-}" == "" && "${TERM:-dumb}" != "dumb" ]]; then
  C_RESET=$'\033[0m'; C_DIM=$'\033[2m';  C_BOLD=$'\033[1m'
  C_RED=$'\033[31m';  C_GRN=$'\033[32m'; C_YLW=$'\033[33m'
  C_BLU=$'\033[34m';  C_CYN=$'\033[36m'
else
  C_RESET=""; C_DIM=""; C_BOLD=""
  C_RED="";   C_GRN=""; C_YLW=""
  C_BLU="";   C_CYN=""
fi

# --------------------------------------------------------------- logging ----

# Everything goes to stderr so a script can still `echo` a real value on stdout.
_log() {
  local tag="$1" colour="$2"; shift 2
  printf '%s%-5s%s %s\n' "$colour" "$tag" "$C_RESET" "$*" >&2
  printf '%s [%-5s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$tag" "$*" >>"$LOG_FILE" 2>/dev/null || true
}

log_info()  { _log "INFO"  "$C_BLU" "$@"; }
log_ok()    { _log "OK"    "$C_GRN" "$@"; }
log_warn()  { _log "WARN"  "$C_YLW" "$@"; }
log_error() { _log "ERROR" "$C_RED" "$@"; }
log_debug() { [[ "${VERBOSE:-0}" == "1" ]] && _log "DEBUG" "$C_DIM" "$@"; return 0; }

log_step() {
  printf '\n%s==>%s %s%s%s\n' "$C_CYN" "$C_RESET" "$C_BOLD" "$*" "$C_RESET" >&2
  printf '\n=== %s === %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >>"$LOG_FILE" 2>/dev/null || true
}

die() { log_error "$@"; exit 1; }

# ------------------------------------------------------------ execution -----

# Run a command, honouring DRY_RUN. Logs the command line at DEBUG.
run() {
  if [[ "${DRY_RUN:-0}" == "1" ]]; then
    printf '%s[dry-run]%s %s\n' "$C_DIM" "$C_RESET" "$*" >&2
    return 0
  fi
  log_debug "\$ $*"
  "$@"
}

# Root privileges: no-op when already root, otherwise prefix with sudo.
if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
  _SUDO=()
else
  _SUDO=(sudo)
fi

as_root() { run ${_SUDO[@]+"${_SUDO[@]}"} "$@"; }

# Run a command as some other account (e.g. `postgres`). Not expressible with
# as_root: `sudo -u X` has no meaning once _SUDO is empty because we are root.
as_user() {
  local u="$1"; shift
  if [[ "$(id -un)" == "$u" ]]; then
    run "$@"
  elif have sudo && [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    run sudo -u "$u" "$@"
  elif [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
    run runuser -u "$u" -- "$@"      # util-linux; always present
  else
    die "Cannot run as '$u': need root or sudo."
  fi
}

# True when we can obtain root without an interactive prompt.
can_sudo() {
  [[ "${EUID:-$(id -u)}" -eq 0 ]] && return 0
  command -v sudo >/dev/null 2>&1 || return 1
  sudo -n true >/dev/null 2>&1
}

require_root() {
  can_sudo && return 0
  if [[ "${DRY_RUN:-0}" == "1" ]]; then
    log_warn "No passwordless root; continuing anyway because --dry-run."
    return 0
  fi
  # An interactive password is acceptable when a human is running this.
  if have sudo && [[ -t 0 || -e /dev/tty ]] && sudo -v 2>/dev/null; then
    return 0
  fi
  die "This step needs root. Re-run as root, or grant passwordless sudo to '$(id -un)'."
}

have() { command -v "$1" >/dev/null 2>&1; }

# dir_private_to_uid DIR UID — DIR is owned by UID and neither its group nor
# anyone else can write it: a directory whose entries only UID can create,
# replace or lock. Used for the install lock's, where UID is root.
dir_private_to_uid() {
  local owner mode
  read -r owner mode < <(stat -c '%u %a' -- "$1" 2>/dev/null) || return 1
  [[ "$owner" == "$2" ]] && (( (8#$mode & 8#022) == 0 ))
}

# A whole number, or the fallback — with a warning when the value was not empty.
#
# Guards arithmetic. `set -u` is on, and inside (( )) bash resolves a bare word
# as a variable name, so `(( x < SWAP_MAX_MB ))` with SWAP_MAX_MB=abc dies with
# "abc: unbound variable" and takes the whole installer down with it. Every knob
# an operator can set from the environment and we then do arithmetic on has to
# come through here.
#
#   SWAP_MAX_MB="$(num_or SWAP_MAX_MB "${SWAP_MAX_MB:-}" 8192)"
num_or() {
  local name="$1" value="${2:-}" fallback="$3"
  if [[ "$value" =~ ^[0-9]+$ ]]; then printf '%s' "$value"; return 0; fi
  [[ -n "$value" ]] && log_warn "$name='$value' is not a whole number; using $fallback."
  printf '%s' "$fallback"
}

# True when the current user can read/write this path without escalating.
writable_by_me() {
  local f="$1"
  if [[ -e "$f" ]]; then
    [[ -r "$f" && -w "$f" ]]
  else
    [[ -w "$(dirname -- "$f")" ]]
  fi
}

# ------------------------------------------------------- interactive I/O -----
#
# ask()/ask_secret() below read actual values, so several can be asked in a
# row, and a test can feed multiple answers from one fixture file instead of
# a real terminal. confirm() further down is a plain y/N gate built on the
# same fd.

PROMPT_TTY="${PROMPT_TTY:-/dev/tty}"      # test seam

# True when input actually reaches PROMPT_TTY right now — the ONE predicate
# can_prompt() and confirm() below both build on, so the two can never
# disagree about whether a keystroke will actually arrive. Opens PROMPT_TTY
# ONCE into _PROMPT_FD, reused by every ask()/ask_secret()/confirm() call this
# run rather than reopened (and, for a plain file, rewound) per question.
#
# "PROMPT_TTY opens" is not, on its own, enough to answer that. Piping the
# installer into sudo — `curl ... | sudo bash` — hands sudo's OWN stdin a
# pipe, not a terminal. Both classic sudo (with use_pty, the common default)
# and Ubuntu 26.04's sudo-rs then run the command inside a pty *of sudo's
# own*, separate from the operator's real terminal, and never forward the
# operator's keystrokes into it when sudo's own stdin was itself a pipe.
# /dev/tty there opens just fine — it IS a real pty — so a plain "did it
# open" check is fooled: it succeeds, and a `read` on it then just blocks
# forever with nothing ever arriving. This is exactly what left
# 85-configure-https.sh's domain prompt hanging under `curl | sudo bash`.
#
# Running as plain root with no sudo in front (e.g. `curl ... | bash` as
# root on a fresh box) hits none of this: /dev/tty there IS the operator's
# real terminal, this process's own piped stdin notwithstanding — and there
# is no SUDO_USER either, which is exactly the signal used below to tell the
# two cases apart. Under sudo, whether fd 0 is a terminal is the one check
# that holds regardless of which sudo implementation sits in front of us:
# sudo only ever hands the command something other than a terminal on stdin
# when it was itself given something other than a terminal.
_prompt_reachable() {
  [[ -t 0 || -z "${SUDO_USER:-}" ]] || return 1
  if [[ -n "${_PROMPT_FD:-}" ]]; then
    [[ "$_PROMPT_FD" != "-1" ]]
    return
  fi
  # Braced, not a bare `exec ... 2>/dev/null`: a bare exec with no command
  # applies every trailing redirection to the shell itself, permanently — it
  # would silence this script's own stderr (every log_* line) for the rest of
  # the run the moment PROMPT_TTY fails to open. Wrapping it in `{ ; }` scopes
  # the redirect to just this group, so fd 2 is restored right after.
  if { exec {_PROMPT_FD}<"$PROMPT_TTY"; } 2>/dev/null; then
    return 0
  fi
  _PROMPT_FD=-1
  return 1
}

# True when a prompt can be shown and answered right now: not --yes, not a
# dry run, and _prompt_reachable (see above).
can_prompt() {
  [[ "${ASSUME_YES:-0}" == "1" ]] && return 1
  [[ "${DRY_RUN:-0}" == "1" ]] && return 1
  _prompt_reachable
}

# A plain y/N gate. --yes answers yes outright, like every other
# --yes-skips-a-question path in this installer. Otherwise this must NEVER
# block: an unreachable prompt (see _prompt_reachable — the unattended-sudo
# case above all) answers "no" immediately, the same as an operator who was
# asked and declined, rather than hang the whole install waiting on a
# keystroke that can never arrive. Kept on the same fd as ask()/ask_secret(),
# not a fresh `</dev/tty` open of its own, so it is subject to the exact same
# reachability check and never disagrees with them mid-run.
confirm() {
  [[ "${ASSUME_YES:-0}" == "1" ]] && return 0
  _prompt_reachable || return 1
  local reply
  printf '%s?%s %s [y/N] ' "$C_YLW" "$C_RESET" "$*" >&2
  read -r -u "$_PROMPT_FD" reply || return 1
  [[ "$reply" =~ ^[Yy]$ ]]
}

# ask NAME "Question" [default] — printf -v's NAME with the answer. The
# question goes to stderr, like every other log line, so stdout stays free for
# a real return value; the answer itself is read from _PROMPT_FD, which
# can_prompt must have opened first.
ask() {
  local name="$1" question="$2" default="${3:-}" reply prompt="$2"
  [[ -n "$default" ]] && prompt="$prompt [$default]"
  printf '%s?%s %s: ' "$C_YLW" "$C_RESET" "$prompt" >&2
  read -r -u "$_PROMPT_FD" reply || reply=""
  [[ -z "$reply" ]] && reply="$default"
  printf -v "$name" '%s' "$reply"
}

# Like ask(), but the answer is never echoed back and never logged — for
# secrets. `read -s` suppresses the echo only when _PROMPT_FD is a real
# terminal; reading from a plain file (a test fixture) has nothing to echo
# anyway, so this is safe either way.
ask_secret() {
  local name="$1" question="$2" reply
  printf '%s?%s %s: ' "$C_YLW" "$C_RESET" "$question" >&2
  read -rs -u "$_PROMPT_FD" reply || reply=""
  printf '\n' >&2
  printf -v "$name" '%s' "$reply"
}

# ------------------------------------------------------------------- apt -----

export DEBIAN_FRONTEND=noninteractive
# Stops `needrestart` from opening a full-screen prompt mid-upgrade on servers.
export NEEDRESTART_MODE=a
export NEEDRESTART_SUSPEND=1

# Keep existing config files on upgrade instead of asking.
APT_OPTS=(
  -y
  -o Dpkg::Options::=--force-confdef
  -o Dpkg::Options::=--force-confold
)

# True while something else holds the dpkg/apt lock.
#
# `fuser` (psmisc) is the accurate test but is not guaranteed to be installed
# before the utils step, so fall back to looking for the processes themselves.
# Note that dpkg takes fcntl locks, which `flock` cannot observe.
_apt_locked() {
  if have fuser; then
    ${_SUDO[@]+"${_SUDO[@]}"} fuser /var/lib/dpkg/lock-frontend >/dev/null 2>&1 && return 0
    ${_SUDO[@]+"${_SUDO[@]}"} fuser /var/lib/apt/lists/lock    >/dev/null 2>&1 && return 0
    return 1
  fi
  pgrep -x 'apt|apt-get|dpkg|aptitude|unattended-upgr' >/dev/null 2>&1
}

# A freshly booted VPS is often still running cloud-init or unattended-upgrades,
# which hold the dpkg lock. Wait it out rather than failing.
apt_wait_for_lock() {
  [[ "${DRY_RUN:-0}" == "1" ]] && return 0
  local waited=0 max="${APT_LOCK_TIMEOUT:-300}"
  while _apt_locked; do
    if (( waited == 0 )); then
      log_warn "Another package manager holds the apt lock; waiting up to ${max}s..."
    fi
    (( waited >= max )) && die "apt lock still held after ${max}s. Try again shortly."
    sleep 5; waited=$(( waited + 5 ))
  done
  (( waited > 0 )) && log_ok "apt lock released after ${waited}s"
  return 0
}

pkg_installed() {
  dpkg-query -W -f='${db:Status-Status}\n' "$1" 2>/dev/null | grep -qx installed
}

apt_update() {
  apt_wait_for_lock
  log_info "Refreshing package lists"
  as_root apt-get update -qq
}

# Install only the packages that are actually missing.
apt_install() {
  local missing=()
  local p
  for p in "$@"; do
    if pkg_installed "$p"; then
      log_debug "already installed: $p"
    else
      missing+=("$p")
    fi
  done

  if (( ${#missing[@]} == 0 )); then
    log_ok "nothing to install (${#@} package(s) already present)"
    return 0
  fi

  log_info "Installing: ${missing[*]}"
  apt_wait_for_lock
  as_root apt-get install "${APT_OPTS[@]}" "${missing[@]}"
}

# ------------------------------------------------------------ versions ------

# major_of v24.20.0 -> 24
major_of() { local v="${1#v}"; printf '%s' "${v%%.*}"; }

# version_gte 1.4.0 1.2.0 -> true
version_gte() {
  [[ "$1" == "$2" ]] && return 0
  local lowest
  lowest="$(printf '%s\n%s\n' "${1#v}" "${2#v}" | sort -V | head -n1)"
  [[ "$lowest" == "${2#v}" ]]
}

# ----------------------------------------------------------- step state -----

step_marker()      { printf '%s/step-%s.done' "$STATE_DIR" "$1"; }
step_is_done()     { [[ -f "$(step_marker "$1")" ]]; }
step_mark_done()   { date -Is >"$(step_marker "$1")" 2>/dev/null || true; }

# ------------------------------------------------------------- secrets ------

# Random alphanumeric string. Alnum-only on purpose: these values end up inside
# SQL literals, URLs and env files, where quoting mistakes are easy to make.
gen_secret() {
  local n="${1:-32}"
  # `head -c` closes the pipe as soon as it has enough bytes, so the producer
  # takes SIGPIPE; that is expected, not an error.
  if have openssl; then
    openssl rand -base64 $(( n * 2 )) 2>/dev/null | LC_ALL=C tr -dc 'A-Za-z0-9' | head -c "$n" || true
  else
    LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c "$n" || true
  fi
  printf '\n'
}

# ---------------------------------------------------------------- URLs -----

# strip_url_credentials URL — the URL without what must not be stored or shown.
#
# For http(s), everything between the scheme and the LAST `@` before the first
# `/` goes, user name and all: a token is as often the whole user part as the
# password half, and a password that holds an unencoded `@` (not valid, but what
# gets pasted) must not leave its tail behind. For any other scheme only a
# `user:password@` goes: `ssh://git@github.com/o/r.git` keeps its `git@`, which is
# a login name rather than a secret and is the only user GitHub answers over ssh,
# so a URL with it stripped would connect as whoever runs ssh (root, for the
# updater) and be refused. The scp-style `git@host:path` has no `scheme://` and is
# left alone. A URL without credentials comes back byte for byte.
#
# The same rule is in backend/src/features/update-run/files.ts (stripCredentials,
# what the API shows) and scripts/update/agentoo-update (strip_credentials, what
# the updater writes to status.json); backend/tests/update-strip-credentials.test.ts
# runs one table through all three, so they cannot drift apart.
strip_url_credentials() {
  local url="$1"
  if [[ "$url" =~ ^([A-Za-z][A-Za-z0-9+.-]*://)([^/]*@)(.*)$ ]]; then
    local scheme="${BASH_REMATCH[1]}" userinfo="${BASH_REMATCH[2]}" rest="${BASH_REMATCH[3]}"
    if [[ "${scheme,,}" == http://* || "${scheme,,}" == https://* || "$userinfo" == *:*@ ]]; then
      url="${scheme}${rest}"
    fi
  fi
  printf '%s\n' "$url"
}

# A URL that is safe to print: no credentials, no query string. A private
# raw.githubusercontent.com URL carries its access token in the query.
loggable_url() { strip_url_credentials "${1%%[?#]*}"; }

# ------------------------------------------------------------ env files -----

# env_get FILE KEY -> value on stdout, non-zero when absent.
env_get() {
  local file="$1" key="$2" val
  [[ -r "$file" ]] || return 1
  val="$(sed -n "s/^[[:space:]]*${key}=//p" "$file" | tail -1)"
  [[ -n "$val" ]] || return 1
  printf '%s\n' "$val"
}

# env_set FILE KEY VALUE — idempotently set KEY=VALUE, creating FILE at 0600.
# Values are passed through the environment rather than `awk -v`, which would
# interpret backslash escapes.
env_set() {
  local file="$1" key="$2" val="$3" tmp
  if [[ "${DRY_RUN:-0}" == "1" ]]; then
    log_info "[dry-run] would set ${key} in ${file}"
    return 0
  fi
  if [[ ! -f "$file" ]]; then
    install -m 600 /dev/null "$file"
  fi
  tmp="$(mktemp)"
  ENV_KEY="$key" ENV_VAL="$val" awk '
    BEGIN { k = ENVIRON["ENV_KEY"]; v = ENVIRON["ENV_VAL"]; done = 0 }
    index($0, k "=") == 1 { if (!done) { print k "=" v; done = 1 } next }
    { print }
    END { if (!done) print k "=" v }
  ' "$file" >"$tmp"
  cat "$tmp" >"$file"          # preserve the original inode, mode and owner
  rm -f "$tmp"
  chmod 600 "$file" 2>/dev/null || true
}

# Give the env file back to the human who ran the installer under sudo.
env_fix_owner() {
  local file="$1"
  [[ -f "$file" ]] || return 0
  [[ "${EUID:-$(id -u)}" -eq 0 ]] || return 0
  local owner="${SUDO_USER:-}"
  [[ -n "$owner" ]] || return 0
  chown "$owner" "$file" 2>/dev/null || true
}

# ------------------------------------------------------ sticky settings -----
#
# Some choices must not evaporate between runs. Without this, a deliberate
#   UFW_TAILSCALE_ONLY=1 ./install.sh --only ufw
# would be undone by a later plain `bootstrap.sh | sudo bash`, silently
# re-opening public SSH. Same for a hand-set NGINX_DOMAIN, which a later run
# would otherwise replace with the auto-detected tailnet name.
#
# config.sh records "<NAME>_EXPLICIT" before applying its default, so we can
# tell "the operator asked for this" apart from "this is just the default".

setting_remember() {
  local name="$1" value="$2"
  env_set "$SETTINGS_FILE" "$name" "$value"
  log_debug "remembered $name=$value in $SETTINGS_FILE"
}

setting_recall() { env_get "$SETTINGS_FILE" "$1"; }

# If the operator did not set NAME this run, restore what an earlier run stored.
sticky_recall() {
  local name="$1" explicit="${1}_EXPLICIT" remembered
  if [[ -n "${!explicit:-}" ]]; then
    log_debug "$name set explicitly this run; not recalling"
    return 0
  fi
  remembered="$(setting_recall "$name" || true)"
  [[ -n "$remembered" ]] || return 0
  printf -v "$name" '%s' "$remembered"
  log_info "Using remembered $name=$remembered (set on an earlier run)"
}

# ------------------------------------------------------------ install role ---
#
# Which part of the system a box runs (docs/hub-and-nodes-plan.md): "hub" (the
# web UI, the library, the node registry), "node" (agents, sessions, projects:
# everything that executes) or "both", today's single-box install and the only
# role this release can install. install.sh resolves the role once, remembers
# it (sticky: INSTALL_ROLE and INSTALL_ROLE_EXPLICIT, declared in config.sh)
# and exports INSTALL_ROLE to its steps. A step run on its own resolves it the
# same way, through step_requires_role.

role_valid() { [[ "$1" == hub || "$1" == node || "$1" == both ]]; }

# role_runs ROLE TAGS — whether an install of ROLE runs a step tagged TAGS (the
# roles field of install.sh's STEPS: a comma list of hub and node). "both" runs
# every step.
role_runs() {
  [[ "$1" == both ]] && return 0
  [[ ",$2," == *",$1,"* ]]
}

# step_requires_role ROLE — the first thing a step that only one role needs
# does, straight after sourcing the libraries. On a box whose role leaves the
# step out it says so in one line and exits 0, so a standalone
# `sudo scripts/65-install-docker.sh` on a hub box does nothing instead of
# installing Docker where nothing will use it. install.sh never starts such a
# step for another role, so under "both" (every box today) this never fires.
#
# The role is INSTALL_ROLE when one was given (install.sh exports it to its
# steps), otherwise the one the last real run remembered, otherwise both. The
# remembered value is read with setting_recall, not sticky_recall: nothing
# here is changing, and sticky_recall would announce "Using remembered ..." at
# the top of every step.
step_requires_role() {
  local needed="$1" role="${INSTALL_ROLE:-both}" script
  [[ "$needed" == hub || "$needed" == node ]] \
    || die "step_requires_role: '$needed' is not a role a step can need (hub or node)."
  if [[ -z "${INSTALL_ROLE_EXPLICIT:-}" ]]; then
    role="$(setting_recall INSTALL_ROLE || true)"
    role="${role:-both}"
  fi
  role_valid "$role" \
    || die "INSTALL_ROLE '$role' is not hub, node or both (remembered in $SETTINGS_FILE unless set in the environment)."
  role_runs "$role" "$needed" && return 0
  script="$(basename -- "${BASH_SOURCE[1]:-$0}")"
  log_info "Skipping $script: it is part of the $needed role, and this box's role is $role."
  exit 0
}

# --- the address of a hub (install.sh --hub) --------------------------------

# Four decimal octets, none with a leading zero (some resolvers read 010 as octal).
_ipv4_valid() {
  local -a octets
  local o
  [[ "$1" =~ ^[0-9]+(\.[0-9]+){3}$ ]] || return 1
  IFS=. read -ra octets <<<"$1"
  for o in "${octets[@]}"; do
    [[ "$o" =~ ^(0|[1-9][0-9]{0,2})$ ]] && (( o <= 255 )) || return 1
  done
}

# Eight groups of 1-4 hex digits, one run of them abbreviated to "::" at most.
_ipv6_valid() {
  local a="$1" head tail group
  local -a hs=() ts=()
  [[ "$a" =~ ^[0-9A-Fa-f:]+$ && "$a" != *:::* ]] || return 1
  # read drops one trailing delimiter, so a lone leading or trailing colon
  # would otherwise count as a group boundary.
  [[ "$a" != :* || "$a" == ::* ]] || return 1
  [[ "$a" != *: || "$a" == *:: ]] || return 1
  if [[ "$a" == *::* ]]; then
    head="${a%%::*}"; tail="${a#*::}"
    [[ "$tail" != *::* ]] || return 1
    IFS=: read -ra hs <<<"$head"
    IFS=: read -ra ts <<<"$tail"
    (( ${#hs[@]} + ${#ts[@]} <= 7 )) || return 1
  else
    IFS=: read -ra hs <<<"$a"
    (( ${#hs[@]} == 8 )) || return 1
  fi
  for group in "${hs[@]}" "${ts[@]}"; do
    [[ "$group" =~ ^[0-9A-Fa-f]{1,4}$ ]] || return 1
  done
}

# Dot-separated labels of letters, digits and inner hyphens; a single label
# ("hub", a short MagicDNS name) is fine. All-numeric input has to be a real
# IPv4 address, so 999.1.1.1 is refused rather than passed off as a name.
_hostname_valid() {
  local h="$1" label
  local -a labels
  (( ${#h} >= 1 && ${#h} <= 253 )) || return 1
  [[ "$h" =~ ^[A-Za-z0-9.-]+$ && "$h" != .* && "$h" != *. ]] || return 1
  if [[ "$h" =~ ^[0-9.]+$ ]]; then _ipv4_valid "$h"; return; fi
  IFS=. read -ra labels <<<"$h"
  for label in "${labels[@]}"; do
    [[ "$label" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$ ]] || return 1
  done
}

# hub_address_valid ADDRESS — what `install.sh --hub` accepts: a host name, an
# IPv4 or IPv6 address, optionally with :PORT, optionally as an http:// or
# https:// URL (an IPv6 address needs [brackets] when it carries a port or a
# scheme). Nothing else: no whitespace, no control or non-ASCII characters, and
# no user:password@, path, query or fragment. The value is stored in
# settings.env, which 90-summary.sh prints in full, so a credential must not be
# able to ride along in it.
hub_address_valid() {
  local a="$1" rest host port="" url=0 has_port=0
  (( ${#a} >= 1 && ${#a} <= 300 )) || return 1
  [[ "$a" == *[[:space:][:cntrl:]]* ]] && return 1
  LC_ALL=C grep -q '[^ -~]' <<<"$a" && return 1
  rest="$a"
  case "${rest,,}" in
    http://*)  rest="${rest:7}"; url=1 ;;
    https://*) rest="${rest:8}"; url=1 ;;
  esac
  (( url )) && rest="${rest%/}"
  if [[ "$rest" == \[* ]]; then
    [[ "$rest" == *\]* ]] || return 1
    host="${rest%%\]*}"; host="${host#\[}"
    rest="${rest#*\]}"
    [[ -z "$rest" || "$rest" == :* ]] || return 1
    [[ -z "$rest" ]] || { has_port=1; port="${rest#:}"; }
    _ipv6_valid "$host" || return 1
  elif [[ "$rest" == *:*:* ]]; then
    (( url )) && return 1
    _ipv6_valid "$rest" || return 1
  else
    host="${rest%%:*}"
    [[ "$rest" == *:* ]] && { has_port=1; port="${rest#*:}"; }
    [[ -n "$host" ]] && _hostname_valid "$host" || return 1
  fi
  if (( has_port )); then
    [[ "$port" =~ ^[0-9]{1,5}$ ]] && (( 10#$port >= 1 && 10#$port <= 65535 )) || return 1
  fi
  return 0
}

# ------------------------------------------------------- managed blocks -----

# Insert or replace a delimited block in a system config file. Content on stdin.
# Re-running replaces the previous block instead of appending a second copy.
#
#   managed_block /etc/redis/redis.conf 0640 <<'EOF'
#   requirepass secret
#   EOF
#
# Sets MANAGED_BLOCK_CHANGED (1 only when the file's bytes actually changed,
# else 0, and always 0 under --dry-run) so a caller can restart a service only
# when its configuration really moved. That means calling this in the current
# shell: as the right-hand side of a pipe it runs in a subshell and the flag is
# lost. An unchanged file is left alone (inode, owner and all) apart from its
# mode, which is still enforced.
managed_block() {
  local file="$1" mode="${2:-0644}"
  local tag="${MANAGED_TAG:-$APP_NAME}"
  local begin="# >>> ${tag} managed >>>"
  local end="# <<< ${tag} managed <<<"
  local content tmp
  MANAGED_BLOCK_CHANGED=0
  content="$(cat)"

  if [[ "${DRY_RUN:-0}" == "1" ]]; then
    log_info "[dry-run] would update the managed block in $file"
    return 0
  fi

  # Only escalate when the target genuinely needs it, so this stays usable on
  # files the invoking user already owns.
  local -a SU=()
  writable_by_me "$file" || SU=(${_SUDO[@]+"${_SUDO[@]}"})

  tmp="$(mktemp)"
  if ${SU[@]+"${SU[@]}"} test -f "$file"; then
    ${SU[@]+"${SU[@]}"} cat "$file" \
      | BEGIN_M="$begin" END_M="$end" awk '
          BEGIN { b = ENVIRON["BEGIN_M"]; e = ENVIRON["END_M"]; skip = 0 }
          $0 == b { skip = 1; next }
          $0 == e { skip = 0; next }
          skip == 0 { print }
        ' >"$tmp"
  fi
  {
    printf '%s\n' "$begin"
    printf '%s\n' "$content"
    printf '%s\n' "$end"
  } >>"$tmp"

  if ${SU[@]+"${SU[@]}"} test -f "$file" && ${SU[@]+"${SU[@]}"} cmp -s "$tmp" "$file"; then
    run ${SU[@]+"${SU[@]}"} chmod "$mode" "$file"
  else
    run ${SU[@]+"${SU[@]}"} install -m "$mode" "$tmp" "$file"
    MANAGED_BLOCK_CHANGED=1
  fi
  rm -f "$tmp"
}
MANAGED_BLOCK_CHANGED=0

# ----------------------------------------------------------- pg_hba.conf -----

# pg_hba_require_socket_password FILE ROLE
#
# Makes unix-socket logins as ROLE authenticate with its password
# (scram-sha-256) instead of whatever rule would match them otherwise, which
# on Ubuntu is `local all all peer`. Peer trusts the OS account name, and the
# services, so every agent session and everything it runs, run as an account
# named like the app's role. Without this, a `psql`, `pg_dump` or driver a
# session starts with no host reaches the live database as that role over
# the default socket, with no password and no DATABASE_URL needed. Nothing of
# ours connects that way: the app, its migrations and its backups all use
# DATABASE_URL over TCP.
#
# The rule sits in its own marked block, directly above the first active rule
# a socket login as ROLE could match (pg_hba.conf is first match wins). On
# Ubuntu's default file that is below `local all postgres peer`, which never
# matches ROLE and has to keep working for `sudo -u postgres psql`, and above
# `local all all peer`. Every other line is left exactly as it was. An earlier
# rule that names ROLE itself (an operator's own `local all agentoo trust`,
# say) stays in the file, never matches socket logins as ROLE again, and is
# reported. `include` directives and +group, /regex and @file user lists count
# as matching, so the block can land too early but never too late.
#
# The database column is `all`, not just the app's database: a role can
# change its own password, so a password-less login as ROLE into any
# database at all (`psql -d postgres`) is as good as one into the app's.
#
# Idempotent: the previous block is lifted out first and the new one goes
# back in the same place, so FILE is rewritten only when something changed.
# Then it is replaced atomically, keeping the original's owner and mode
# (postgres:postgres 0640 on Ubuntu; the server cannot read it otherwise),
# with the previous version kept as FILE.<tag>-bak.
#
# Sets PG_HBA_CHANGED (1 if FILE was rewritten, else 0) and PG_HBA_BACKUP.
# Validating the result and reloading the server are the caller's job (see
# scripts/60-install-postgres.sh).
pg_hba_require_socket_password() {
  local file="$1" role="$2"
  local tag="${MANAGED_TAG:-$APP_NAME}"
  local begin="# >>> ${tag} managed: socket auth >>>"
  local end="# <<< ${tag} managed: socket auth <<<"
  PG_HBA_CHANGED=0
  PG_HBA_BACKUP="${file}.${tag}-bak"

  # Written into the file unquoted, so it has to be one plain token, and not
  # one of the words pg_hba.conf gives a meaning of its own.
  if [[ ! "$role" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]*$ ]] \
     || [[ "$role" =~ ^(all|sameuser|samerole|samegroup|replication)$ ]]; then
    die "Refusing to write a pg_hba.conf rule for role '$role': not a plain role name."
  fi

  if [[ "${DRY_RUN:-0}" == "1" ]]; then
    log_info "[dry-run] would require a password for unix-socket logins as '$role' in $file"
    return 0
  fi

  local -a SU=()
  writable_by_me "$file" || SU=(${_SUDO[@]+"${_SUDO[@]}"})
  ${SU[@]+"${SU[@]}"} test -f "$file" || die "No pg_hba.conf at $file"

  local rule block
  rule="$(printf '%-7s %-15s %-39s %s' local all "$role" scram-sha-256)"
  block="$(printf '%s\n' \
    "$begin" \
    "# Written by ${tag}'s installer (scripts/60-install-postgres.sh): role" \
    "# $role gives its password over the unix socket as well. Under peer auth" \
    "# any process running as OS user $role, every agent session included," \
    "# could log in as it with no password. Keep this above every rule that" \
    "# could match $role; the installer moves it back there on each run." \
    "$rule" \
    "$end")"

  local tmp notes
  tmp="$(mktemp)"
  notes="$(mktemp)"
  # shellcheck disable=SC2016  # awk program, not shell
  if ! ${SU[@]+"${SU[@]}"} cat "$file" \
      | HBA_ROLE="$role" HBA_BEGIN="$begin" HBA_END="$end" HBA_BLOCK="$block" \
        HBA_NOTES="$notes" awk '
          # 2: the rule names role itself; 1: it could match role (all,
          # +group, /regex, @file, include*); 0: it cannot.
          function matches(s,   f, nf, u, nu, i, t, could) {
            sub(/#.*/, "", s)
            nf = split(s, f)
            if (nf == 0) return 0
            if (f[1] ~ /^include(_if_exists|_dir)?$/) return 1
            if (f[1] != "local" || nf < 3 || f[2] == "replication") return 0
            nu = split(f[3], u, ",")
            could = 0
            for (i = 1; i <= nu; i++) {
              t = u[i]
              if (t ~ /^".*"$/) {             # quoted: a literal role name
                if (substr(t, 2, length(t) - 2) == role) return 2
                continue
              }
              if (t == role) return 2
              if (t == "all" || t ~ /^[+\/@]/) could = 1
            }
            return could
          }
          BEGIN {
            role = ENVIRON["HBA_ROLE"]; b = ENVIRON["HBA_BEGIN"]; e = ENVIRON["HBA_END"]
            notes = ENVIRON["HBA_NOTES"]; inblock = 0; n = 0; at = 0
          }
          $0 == b { inblock = 1; next }
          $0 == e { inblock = 0; next }
          inblock { next }
          {
            line[++n] = $0
            m = matches($0)
            if (m && !at) at = n
            if (m == 2) print $0 > notes
          }
          END {
            # A begin marker with no end: everything after it was skipped.
            # Refuse rather than write a file missing those lines.
            if (inblock) exit 3
            if (!at) at = n + 1
            for (i = 1; i < at; i++) print line[i]
            print ENVIRON["HBA_BLOCK"]
            for (i = at; i <= n; i++) print line[i]
          }
        ' >"$tmp"; then
    rm -f "$tmp" "$notes"
    die "Could not update $file: it has a '$begin' line with no '$end' after it. Fix that by hand."
  fi

  if ${SU[@]+"${SU[@]}"} cmp -s "$tmp" "$file"; then
    log_ok "pg_hba.conf already requires a password for unix-socket logins as '$role'"
  else
    local mode uid gid staged
    read -r mode uid gid < <(${SU[@]+"${SU[@]}"} stat -c '%a %u %g' "$file")
    [[ -n "$gid" ]] || die "Could not read the owner and mode of $file"
    local -a own=()
    if (( ${#SU[@]} > 0 )) || [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
      own=(-o "$uid" -g "$gid")
    fi
    staged="$(dirname -- "$file")/.$(basename -- "$file").${tag}-new"
    run ${SU[@]+"${SU[@]}"} install -m "$mode" ${own[@]+"${own[@]}"} "$tmp" "$staged"
    run ${SU[@]+"${SU[@]}"} cp -p "$file" "$PG_HBA_BACKUP"
    run ${SU[@]+"${SU[@]}"} mv -f "$staged" "$file"
    PG_HBA_CHANGED=1
    log_ok "pg_hba.conf now requires a password for unix-socket logins as '$role' (previous version: $PG_HBA_BACKUP)"
  fi

  local note
  while IFS= read -r note; do
    log_warn "$file also has \`$note\`, below the managed rule: socket logins as '$role' no longer reach it."
  done <"$notes"
  rm -f "$tmp" "$notes"
}

# ------------------------------------------------------------------ https ---
#
# Backs the optional custom-domain HTTPS in scripts/85-configure-https.sh, and
# the TLS-or-not decision scripts/66-install-nginx.sh makes on every run.
# LETSENCRYPT_DIR comes from lib/config.sh, sourced after this file everywhere
# it matters — same deferred-lookup pattern managed_block() above already
# relies on for $APP_NAME.

# A domain this installer will attempt to get a Let's Encrypt certificate for:
# a lowercase FQDN, at most 253 characters, at least two labels, each label
# [a-z0-9-] and never starting or ending with '-'. Rejects '*.' wildcards,
# '*.ts.net' (Tailscale's own name space has its own certificate story), bare
# IPv4 literals, and anything non-ASCII — an internationalised name has to
# arrive already punycoded (xn--...), not as raw UTF-8.
https_domain_valid() {
  local d="$1" label
  (( ${#d} >= 1 && ${#d} <= 253 )) || return 1
  [[ "$d" == "${d,,}" ]] || return 1
  # No [[:ascii:]] bracket class in glibc's regex, so check byte range
  # directly in the C locale instead: anything outside printable ASCII
  # (space through tilde) is rejected.
  LC_ALL=C grep -q '[^ -~]' <<<"$d" && return 1
  case "$d" in
    *'*'*)    return 1 ;;
    *.ts.net) return 1 ;;
  esac
  [[ "$d" =~ ^[0-9]+(\.[0-9]+){3}$ ]] && return 1   # bare IPv4 literal
  local IFS=.
  local -a labels=($d)
  (( ${#labels[@]} >= 2 )) || return 1
  for label in "${labels[@]}"; do
    [[ "$label" =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || return 1
  done
  return 0
}

# True when a live certificate (not just a renewal placeholder) exists for
# DOMAIN. Deliberately never through run() — this has to answer truthfully
# even under DRY_RUN=1, which is exactly when callers most need to know
# whether they may claim "would render TLS". `sudo -n` rather than as_root
# when not root: certbot's certs are root-only, but this must never itself
# prompt for a password just to decide what a dry run would print.
https_cert_present() {
  local d="$1"
  local dir="${LETSENCRYPT_DIR}/live/$d"
  if [[ "${EUID:-$(id -u)}" -eq 0 ]]; then
    [[ -s "$dir/fullchain.pem" && -s "$dir/privkey.pem" ]]
    return
  fi
  have sudo || return 1
  sudo -n test -s "$dir/fullchain.pem" 2>/dev/null && sudo -n test -s "$dir/privkey.pem" 2>/dev/null
}

# 0 on any HTTP reply at all, including an error status — this only proves
# nginx is listening and terminating TLS for DOMAIN, not that the app behind
# it is healthy. --resolve pins the connection to this host regardless of what
# DNS says right now, so it works before the Cloudflare A record has
# propagated, or when it deliberately points elsewhere.
https_probe() {
  local d="$1"
  curl -sS -o /dev/null --max-time 5 --resolve "${d}:443:127.0.0.1" "https://${d}/"
}

# ------------------------------------------------------------ tailscale -----

# The node's MagicDNS name (host.tailnet-xxxx.ts.net), with the trailing dot
# Tailscale reports stripped. Non-zero when Tailscale is down or MagicDNS is off.
tailscale_dns_name() {
  have tailscale || return 1
  local json name
  json="$(tailscale status --json 2>/dev/null)" || return 1
  [[ -n "$json" ]] || return 1
  if have jq; then
    name="$(printf '%s' "$json" | jq -r '.Self.DNSName // empty' 2>/dev/null)"
  fi
  # jq is installed by the utils step, but do not depend on it having run.
  if [[ -z "${name:-}" ]]; then
    name="$(printf '%s' "$json" | tr ',' '\n' | grep -m1 '"DNSName"' \
            | sed -n 's/.*"DNSName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
  fi
  name="${name%.}"
  [[ -n "$name" ]] || return 1
  printf '%s\n' "$name"
}

# Every address this node answers on: MagicDNS name first, then IPs.
tailscale_endpoints() {
  local name ip
  name="$(tailscale_dns_name || true)"
  [[ -n "$name" ]] && printf '%s\n' "$name"
  while read -r ip; do
    [[ -n "$ip" ]] && printf '%s\n' "$ip"
  done < <(tailscale ip 2>/dev/null || true)
}

# Format one endpoint as a URL, bracketing IPv6 as the syntax requires.
tailscale_url() {
  local host="$1" scheme="${2:-http}"
  case "$host" in
    *:*) printf '%s://[%s]/\n' "$scheme" "$host" ;;
    *)   printf '%s://%s/\n' "$scheme" "$host" ;;
  esac
}

# ------------------------------------------------------------- services -----

# systemd is absent in most containers; degrade to a warning rather than dying,
# so the rest of the install still completes. SYSTEMD_PROBE_DIR is a test seam:
# without it a test's answer would depend on the machine it happens to run on.
has_systemd() { [[ -d "${SYSTEMD_PROBE_DIR:-/run/systemd/system}" ]]; }

svc_is_active()  { has_systemd && systemctl is-active  --quiet "$1"; }
svc_is_enabled() { has_systemd && systemctl is-enabled --quiet "$1" 2>/dev/null; }

svc_enable_now() {
  local svc="$1"
  if ! has_systemd; then
    log_warn "systemd unavailable; cannot enable '$svc'. Start it manually."
    return 0
  fi
  as_root systemctl enable --now "$svc"
}

svc_start() {
  local svc="$1"
  has_systemd || { log_warn "systemd unavailable; cannot start '$svc'."; return 0; }
  as_root systemctl start "$svc"
}

svc_restart() {
  local svc="$1"
  has_systemd || { log_warn "systemd unavailable; cannot restart '$svc'."; return 0; }
  as_root systemctl restart "$svc"
}

svc_reload() {
  local svc="$1"
  has_systemd || { log_warn "systemd unavailable; cannot reload '$svc'."; return 0; }
  as_root systemctl reload "$svc"
}

# ------------------------------------------------------- update bookkeeping --
#
# The updater (scripts/update/agentoo-update) runs this installer and watches
# it through two small files. status.json is the live record the web UI polls;
# installed.json says which commit was last installed in full. Both live in
# $UPDATE_STATE_DIR and are written atomically (temp file + rename) so a reader
# never sees half a document.

# update_status JQ_FILTER [jq args...]
#
# Patches status.json, and only when the updater asked for it by setting
# AGENTOO_UPDATE_STATUS: a manual install and --dry-run never touch it. The
# filter runs as `jq [args] FILTER`, so values go in with --arg/--argjson and
# are never spliced into the filter text:
#
#   update_status '.phase = $p' --arg p migrating
#
# heartbeatAt is refreshed too. The read-modify-write is serialised with the
# updater's own heartbeat loop on <status>.lock, because without it one of the
# two would silently overwrite the other's change. A failure is reported and
# swallowed: losing a progress marker must never fail an install.
update_status() {
  local status="${AGENTOO_UPDATE_STATUS:-}"
  [[ -n "$status" ]] || return 0
  [[ "${DRY_RUN:-0}" == "1" ]] && return 0
  [[ -f "$status" ]] || { log_debug "update_status: $status does not exist"; return 0; }
  have jq || { log_debug "update_status: jq not installed"; return 0; }
  local filter="$1" tmp now
  shift
  now="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  tmp="$(mktemp "${status}.XXXXXX")" || { log_warn "Could not write next to $status (not fatal)."; return 0; }
  if ! (
        trap - ERR
        flock -w 10 8 || exit 1
        jq --arg _now "$now" "$@" "($filter) | .heartbeatAt = \$_now" "$status" >"$tmp" \
          && chmod 0644 "$tmp" \
          && mv -f "$tmp" "$status"
      ) 8>"${status}.lock" 2>/dev/null; then
    rm -f "$tmp"
    log_warn "Could not update $status (not fatal)."
  fi
  return 0
}

# major.minor.build from a version.json on stdin; non-zero unless all three are
# whole numbers. The numbers end up in a status file the UI compares against
# the running version, so a malformed one must not become a version string.
version_string() {
  jq -er 'select([.major, .minor, .build] | all(type == "number" and . >= 0 and . == floor))
          | "\(.major).\(.minor).\(.build)"' 2>/dev/null
}

# record_installed BY — writes installed.json for the checkout's HEAD, BY being
# "install" (a manual run) or "update" (the updater writes its own; this is for
# install.sh). Read through git as the service account, which owns the checkout
# (root would trip git's dubious-ownership check), and refused for a checkout
# with local changes: HEAD is then not what was installed, and recording it
# would make Update now call a modified tree "up to date".
record_installed() {
  local by="$1" dir="${UPDATE_STATE_DIR:-/var/lib/${APP_NAME}/update}" sha version tmp
  [[ "${DRY_RUN:-0}" == "1" ]] && return 0
  have jq || { log_warn "jq is not installed; not recording this install."; return 0; }
  have git || { log_warn "git is not installed; not recording this install."; return 0; }

  sha="$(as_user "$APP_USER" git -C "$REPO_ROOT" rev-parse --verify -q HEAD 2>/dev/null || true)"
  if [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    log_warn "$REPO_ROOT is not a git checkout readable by $APP_USER; not recording this install."
    return 0
  fi
  if [[ -n "$(as_user "$APP_USER" git -C "$REPO_ROOT" status --porcelain --untracked-files=no 2>/dev/null || true)" ]]; then
    log_info "The checkout has local changes; not recording $sha as installed."
    return 0
  fi
  version="$(as_user "$APP_USER" git -C "$REPO_ROOT" show HEAD:version.json 2>/dev/null | version_string)" || {
    log_warn "version.json at $sha is missing or malformed; not recording this install."
    return 0
  }

  tmp="$(mktemp)"
  jq -n --arg sha "$sha" --arg v "$version" --arg at "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" --arg by "$by" \
    '{schema: 1, sha: $sha, version: $v, installedAt: $at, by: $by}' >"$tmp"
  if as_root install -d -m 0755 "$dir" \
     && as_root install -m 0644 "$tmp" "$dir/.installed.json.new" \
     && as_root mv -f "$dir/.installed.json.new" "$dir/installed.json"; then
    log_ok "Recorded $version ($sha) as installed"
  else
    log_warn "Could not write $dir/installed.json (not fatal; the next update will run the installer again)."
  fi
  rm -f "$tmp"
}

# -------------------------------------------------------------- node drain ---
#
# A drained node starts no new agent turns while the running ones finish, so
# the worker restart that follows does not cut a turn short. The state lives in
# the backend (`bun run node:drain`, backend/README.md "Node drain"); this is
# the installer's side of it.
#
# Every helper degrades to "do nothing": under --dry-run, with NODE_DRAIN=0,
# when the worker unit is not installed (a first install has nothing to
# protect), or when this checkout predates the CLI (warned once: the restart
# then cuts turns short as it always did). A drain is a courtesy to running
# turns, never a precondition for an update, so no helper fails the install and
# each returns 0, which also keeps it safe under `set -e`.

_NODE_DRAIN_BEGUN=0     # this process began the drain, so it must not begin it twice
_NODE_DRAIN_WARNED=0

# Who owns a drain this run begins. The updater hands its own owner down in
# AGENTOO_DRAIN_OWNER and ends that drain itself. A manual run is
# install-<pid of install.sh> (install.sh exports it, so every step agrees even
# though each is its own process); the backend ends an install-<pid> drain on
# its own once that pid is gone, which is the net under a run killed outright.
node_drain_owner() { printf '%s' "${AGENTOO_DRAIN_OWNER:-install-${AGENTOO_INSTALL_PID:-$$}}"; }

# A drain begun by a manual run is noted here so install.sh's exit trap, which
# cannot see inside a step's process, knows there is something to release
# without starting bun on every exit of every run.
_node_drain_marker() { printf '%s/node-drain.owner' "${STATE_DIR:-$REPO_ROOT/.state}"; }

_node_drain_usable() {
  [[ "${DRY_RUN:-0}" == "1" ]] && return 1
  if [[ "${NODE_DRAIN:-1}" == "0" ]]; then
    log_debug "node drain: off (NODE_DRAIN=0)"
    return 1
  fi
  if ! has_systemd || [[ ! -f "${SYSTEMD_UNIT_DIR:-/etc/systemd/system}/${APP_NAME}-worker.service" ]]; then
    log_debug "node drain: no ${APP_NAME}-worker unit installed, nothing to protect"
    return 1
  fi
  if ! grep -q '"node:drain"' "${BACKEND_DIR:-$REPO_ROOT/backend}/package.json" 2>/dev/null || ! have bun; then
    if (( ! _NODE_DRAIN_WARNED )); then
      _NODE_DRAIN_WARNED=1
      log_warn "No node:drain command in ${BACKEND_DIR:-$REPO_ROOT/backend} (or no bun); restarting without draining, so a running turn may be cut short."
    fi
    return 1
  fi
  return 0
}

# Runs `bun run node:drain ARGS` in the backend as the service account, with
# the install's DATABASE_URL and REDIS_URL set. .env is not readable by that
# account on every box (root-owned when the installer ran as root), so it is
# read here and handed over on stdin: not on argv, where any local user could
# read the Redis password, and not in a command line `run` logs under -v. Not
# through the environment either, because `sudo -u` drops it. No `--` between
# the script name and its arguments: bun hands everything after the script name
# to the script, and not every bun release strips a `--` before doing so.
_node_drain_cli() {
  local home bun_bin db redis
  home="$(getent passwd "$APP_USER" 2>/dev/null | cut -d: -f6 || true)"
  [[ -n "$home" ]] || home="/home/$APP_USER"
  bun_bin="$(command -v bun)"
  db="$(env_get "$ENV_FILE" DATABASE_URL || true)"
  redis="$(env_get "$ENV_FILE" REDIS_URL || true)"
  # shellcheck disable=SC2016  # the single-quoted program runs in the child shell
  printf 'export DATABASE_URL=%q REDIS_URL=%q\n' "$db" "$redis" \
    | as_user "$APP_USER" env HOME="$home" PATH="/usr/local/bin:/usr/bin:/bin" \
        bash -c 'eval "$(cat)"; dir="$1"; shift; cd "$dir" && exec "$@"' _ \
        "${BACKEND_DIR:-$REPO_ROOT/backend}" "$bun_bin" run node:drain "$@"
}

# node_drain_begin [update|install|manual]
node_drain_begin() {
  local reason="${1:-}" owner rc=0
  if [[ -z "$reason" ]]; then
    if [[ "${AGENTOO_UPDATE_RUN:-0}" == "1" ]]; then reason=update; else reason=install; fi
  fi
  _node_drain_usable || return 0
  (( _NODE_DRAIN_BEGUN )) && return 0
  owner="$(node_drain_owner)"
  log_info "Draining the node (owner $owner): no new agent turn starts until it is released"
  _node_drain_cli begin --owner "$owner" --reason "$reason" >&2 || rc=$?
  if (( rc == 0 )); then
    _NODE_DRAIN_BEGUN=1
    if [[ -z "${AGENTOO_DRAIN_OWNER:-}" ]]; then
      printf '%s\n' "$owner" >"$(_node_drain_marker)" 2>/dev/null || true
    fi
  else
    log_warn "Could not begin the node drain (exit $rc); continuing, so a running turn may be cut short."
  fi
  return 0
}

# Shows the CLI's JSON progress lines (one per ~5 s) as they arrive, and mirrors
# them into status.json. Only changes are logged, so a 30-minute wait is not
# 360 identical lines.
_node_drain_progress() {
  local deadline="$1" line running waiting last=""
  while IFS= read -r line; do
    [[ "$line" == "{"* ]] || { log_debug "node:drain: $line"; continue; }
    have jq || continue
    running="$(jq -r '.running // empty' <<<"$line" 2>/dev/null || true)"
    waiting="$(jq -r '.waiting // empty' <<<"$line" 2>/dev/null || true)"
    [[ "$running" =~ ^[0-9]+$ && "$waiting" =~ ^[0-9]+$ ]] || continue
    [[ "$running/$waiting" == "$last" ]] && continue
    last="$running/$waiting"
    log_info "Waiting for turns to finish: $running running, $waiting waiting"
    update_status '.phase = "waiting_for_turns" | .drain = {running: $r, waiting: $w, deadline: $d}' \
      --argjson r "$running" --argjson w "$waiting" --arg d "$deadline"
  done
}

# Waits, up to NODE_DRAIN_TIMEOUT seconds, for the running turns to finish. On
# timeout it warns and carries on: restarting anyway is the agreed behaviour,
# and a turn that is cut short is recovered by the worker's turn-reconcile pass
# on its next start.
node_drain_wait() {
  _node_drain_usable || return 0
  local timeout deadline rc=0
  timeout="$(num_or NODE_DRAIN_TIMEOUT "${NODE_DRAIN_TIMEOUT:-}" 1800)"
  deadline="$(date -u -d "+${timeout} seconds" '+%Y-%m-%dT%H:%M:%SZ')"
  log_info "Waiting up to ${timeout}s for running turns to finish (NODE_DRAIN_TIMEOUT)"
  _node_drain_cli wait --timeout "$timeout" --json | _node_drain_progress "$deadline" \
    || rc=${PIPESTATUS[0]}
  update_status '.drain = null'
  case "$rc" in
    0) log_ok "No turn is running; safe to restart" ;;
    3) log_warn "Turns were still running after ${timeout}s; restarting anyway. They are cut short and recovered by the worker." ;;
    *) log_warn "node:drain wait failed (exit $rc); continuing without waiting." ;;
  esac
  return 0
}

# Releases a drain this run began. A drain whose owner was handed down in
# AGENTOO_DRAIN_OWNER is the updater's to release, so that case does nothing;
# so does a run that never began one (no marker). Exit 4 means "not the owner",
# i.e. someone already released it, which is the outcome we wanted.
node_drain_end() {
  [[ -z "${AGENTOO_DRAIN_OWNER:-}" ]] || return 0
  local marker owner rc=0
  marker="$(_node_drain_marker)"
  [[ -f "$marker" ]] || return 0
  owner="$(node_drain_owner)"
  if [[ "$(cat "$marker" 2>/dev/null || true)" != "$owner" ]]; then
    rm -f "$marker"      # an earlier run's: its pid is gone, so the backend releases it
    return 0
  fi
  _node_drain_usable || return 0
  log_info "Releasing the node drain (owner $owner)"
  _node_drain_cli end --owner "$owner" >&2 || rc=$?
  case "$rc" in
    0) log_ok "Node drain released; queued turns resume"; rm -f "$marker" ;;
    4) log_debug "node drain was already released"; rm -f "$marker" ;;
    *) log_warn "Could not release the node drain (exit $rc). Agents stay paused until it is: see 'Node drain' in backend/README.md." ;;
  esac
  return 0
}

# Restart a unit that runs agent turns once the node has drained. Begins the
# drain if this process has not, so it also works from a step that runs before
# the backend step; whoever began it releases it (see node_drain_end).
svc_restart_drained() {
  local svc="$1"
  node_drain_begin
  node_drain_wait
  svc_restart "$svc"
}

# -------------------------------------------------------------- tracing -----

_on_err() {
  local code=$? line=${BASH_LINENO[0]:-?} src=${BASH_SOURCE[1]:-?}
  log_error "failed with exit $code at ${src##*/}:${line}"
  log_error "full log: $LOG_FILE"
  exit "$code"
}
trap _on_err ERR

# ---------------------------------------------------------- service account ---

# Make sure the account the services run as exists, with a home directory.
#
# Needed because APP_USER falls back to a dedicated account when the installer
# would otherwise run everything as root, and that account will not exist on a
# fresh box. A system account: no login shell, no password, nothing to log in
# with. The home directory is not optional — bun, git and the Claude CLI all
# write under $HOME, and a service with a home it cannot write to fails in
# confusing ways much later.
ensure_service_user() {
  local user="$1" home="${2:-/home/$1}"

  if id -u "$user" >/dev/null 2>&1; then
    local existing
    existing="$(getent passwd "$user" | cut -d: -f6)"
    if [[ -z "$existing" || ! -d "$existing" ]]; then
      as_root install -d -o "$user" -g "$user" -m 0755 "$home"
      as_root usermod -d "$home" "$user"
      log_ok "Gave $user a home directory at $home"
    fi
    return 0
  fi

  as_root useradd --system --create-home --home-dir "$home" \
    --shell /usr/sbin/nologin --user-group "$user" \
    || die "Could not create the service account '$user'."
  log_ok "Created the service account $user ($home)"
}

# Hand directories to the account the services run as.
#
# Must happen *before* anything runs as that account. An install that used to run
# as root leaves a root-owned node_modules behind, and bun cannot then replace
# the symlinks in node_modules/.bin — it reports "Failed to link <pkg>: EEXIST",
# because the symlink exists and removing it is denied. Missing directories are
# skipped: they are created with the right owner later.
#
# The top-level check below only ever caught a directory that bootstrap.sh (or
# an earlier root run) left wholesale-owned by root. It missed the case a
# `sudo -u agentoo git switch <branch>` in /opt/agentoo just hit in the wild:
# bootstrap.sh updates an existing clone by running `git fetch`/`checkout` as
# root (see its clone/update block), and git only ever rewrites the files and
# directories a fetch or checkout actually touches — it never re-owns the
# directory it was invoked in. So REPO_ROOT itself stayed agentoo-owned from
# an earlier chown while everything an update touched underneath, including
# `.git/objects`, was left root-owned. The top-level-only check above sees
# REPO_ROOT and declares the tree fine, so it never repaired any of that, and
# the next `git switch` run as the app user could not replace files inside
# those root-owned directories.
#
# So REPO_ROOT additionally gets a deep check: `find ... -print -quit` stops
# at the first path not owned by $user, which is cheap when the tree is
# broken — the case this exists for — but on a tree that is already fully
# correct there is no shortcut: proving "nothing is wrong" means visiting
# every entry. That cost is deliberately paid only for REPO_ROOT, not for
# every directory this may be called with. PROJECTS_DIR (and SOURCES_DIR,
# LIBRARY_DIR, ATTACHMENTS_DIR, SSH_KEYS_DIR) can hold many project worktrees
# with their own node_modules, files written by project containers, and the
# editor feature's PROJECTS_DIR/.editor runtime directory — a full walk there
# on every install run would be slow, and something other than $user owning a
# file in there is routine, not a bug: a project's compose stack can bind-
# mount a Postgres data directory owned by uid 999 or 70, or leave files a
# container wrote as root. They are also gitignored (see .gitignore), so
# bootstrap.sh's root-run git commands never write inside them — the failure
# this exists for cannot occur there. Even though they default to living
# physically inside REPO_ROOT, the deep check prunes them out by path for
# that same reason.
#
# The repair has to honour that exact same prune list, not just the
# detection — an earlier version of this found the mismatch correctly and
# then repaired it with a plain `chown -R "$dir"`, which, having ignored the
# prune list, re-owned every project's runtime data underneath REPO_ROOT
# anyway: precisely the hazard the prune exists to avoid. So the pruning
# `find` expression is built once and shared verbatim by both: detection
# stops at the first hit (`-print -quit`), so it stays cheap; repair instead
# walks to completion and re-owns every hit in place (`-exec chown -h ... {}
# +`), never touching a path the prune excluded. `-h` so a symlink under
# REPO_ROOT that happens to point at a pruned directory, or outside the tree
# entirely, has its own ownership fixed rather than whatever it points to.
#
# The top-level fast path below is unrelated and unchanged: it only fires
# when REPO_ROOT *itself* is not owned by $user — a tree left wholesale-root,
# e.g. a fresh clone never handed to the app user at all — and a plain
# recursive chown of the whole directory is correct there: nothing under it
# is project data yet, since install.sh has not had a chance to create any.
reconcile_ownership() {
  local user="$1"; shift
  local dir
  for dir in "$@"; do
    [[ -d "$dir" ]] || continue

    if [[ "$(stat -c '%U' "$dir" 2>/dev/null)" != "$user" ]]; then
      log_info "Reassigning $dir to $user"
      as_root chown -R "$user:$user" "$dir"
      log_ok "Reassigned $dir"
      continue
    fi

    # Deep check: REPO_ROOT only — see the comment above this function.
    [[ "$dir" == "${REPO_ROOT:-}" ]] || continue

    local -a prune_expr=()
    local sibling first=1
    for sibling in "${PROJECTS_DIR:-}" "${SOURCES_DIR:-}" "${LIBRARY_DIR:-}" \
                   "${ATTACHMENTS_DIR:-}" "${SSH_KEYS_DIR:-}" "${BACKUPS_DIR:-}"; do
      [[ -n "$sibling" ]] || continue
      if (( first )); then
        prune_expr+=( "(" -path "$sibling" ); first=0
      else
        prune_expr+=( -o -path "$sibling" )
      fi
    done
    (( first )) || prune_expr+=( ")" -prune -o )

    local offender
    offender="$(find "$dir" "${prune_expr[@]}" "!" -user "$user" -print -quit 2>/dev/null)" || true
    if [[ -n "$offender" ]]; then
      log_info "Found paths under $dir not owned by $user (e.g. $offender); reassigning"
      as_root find "$dir" "${prune_expr[@]}" "!" -user "$user" -exec chown -h "$user:$user" {} +
      log_ok "Reassigned mismatched paths under $dir"
    fi
  done
}
