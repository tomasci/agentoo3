#!/usr/bin/env bash
# One-click updates, the root half: the updater script, its configuration, and
# the systemd units that run it. Also where the backend's update check learns
# which repository to look at (UPDATE_CHECK_URL, below).
#
# The web UI's "Update now" cannot do anything itself: the API is a non-root
# service with NoNewPrivileges=true, so it cannot sudo or start a process. All
# it can do is create an EMPTY file in the trigger directory. A root .path unit
# notices the file and starts a root oneshot (scripts/update/agentoo-update),
# which fast-forwards the checkout, drains the node and runs this installer
# non-interactively. The trigger carries no parameters and root never reads it:
# "update" always means the tip of the branch in update.conf, with this box's
# stored settings.
#
# Whether there is an update to install is not decided here or by the updater:
# the backend's own hourly check (backend/src/features/updates/) reads a
# version.json and puts a notification in the bell. This step only makes that
# check read the repository this install follows.
#
# Nothing here ever stops or restarts agentoo-update.service. This step runs
# inside the updater's own installer run, and the updater may be the process
# executing it.

_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/common.sh
. "$_dir/lib/common.sh"
# shellcheck source=scripts/lib/config.sh
. "$_dir/lib/config.sh"

log_step "One-click updates"

UPDATER_SRC="$SCRIPTS_DIR/update/agentoo-update"
UPDATE_UNIT="${APP_NAME}-update"
# Units of a pre-release build, which ran its own check. Only ever removed.
LEGACY_CHECK_UNIT="${APP_NAME}-update-check"
LEGACY_CHECK_UNIT_EXTS=(timer path service)

# The retired units that exist on this box, one name per line. Unit files, and
# not systemctl, say whether there is anything to remove: the answer is the same
# in a dry run and with no systemd.
legacy_check_units() {
  local ext
  for ext in "${LEGACY_CHECK_UNIT_EXTS[@]}"; do
    if [[ -e "$SYSTEMD_UNIT_DIR/${LEGACY_CHECK_UNIT}.${ext}" || -L "$SYSTEMD_UNIT_DIR/${LEGACY_CHECK_UNIT}.${ext}" ]]; then
      printf '%s\n' "${LEGACY_CHECK_UNIT}.${ext}"
    fi
  done
}

# Sticky, the same way UFW_TAILSCALE_ONLY is: only an explicit value is
# remembered, so the default is never frozen into settings.env.
sticky_recall UPDATE_ENABLE
[[ "$UPDATE_ENABLE" == "0" || "$UPDATE_ENABLE" == "1" ]] \
  || die "UPDATE_ENABLE must be 0 or 1 (got '$UPDATE_ENABLE')."
# UPDATE_ENABLE=0 deletes the trigger directory (below), as root and recursively,
# and UPDATE_TRIGGER_DIR can be overridden. So the only path accepted is the
# shape this installer creates, and a typo cannot aim the removal at something
# else. Checked before anything is written (settings.env included), dry-run too.
if [[ "$UPDATE_ENABLE" == "0" && "$UPDATE_TRIGGER_DIR" != /*/trigger ]]; then
  die "Refusing to remove '$UPDATE_TRIGGER_DIR' with UPDATE_ENABLE=0: the trigger directory must be an absolute path ending in /trigger."
fi
[[ -n "$UPDATE_ENABLE_EXPLICIT" ]] && setting_remember UPDATE_ENABLE "$UPDATE_ENABLE"

if ! has_systemd; then
  log_warn "systemd is not running here; not installing the one-click updater."
  exit 0
fi

[[ -f "$UPDATER_SRC" ]] || die "No updater script at $UPDATER_SRC."
# Refuse to replace a working updater with one that does not even parse.
bash -n "$UPDATER_SRC" || die "$UPDATER_SRC has a syntax error; keeping the installed updater."

require_root

if [[ "${DRY_RUN:-0}" == "1" ]]; then
  if [[ "$UPDATE_ENABLE" == "1" ]]; then
    log_info "[dry-run] would create $UPDATE_STATE_DIR (root), $UPDATE_TRIGGER_DIR ($APP_USER) and $UPDATE_LOG_DIR (root:$APP_USER, 0750)"
  else
    log_info "[dry-run] would create $UPDATE_STATE_DIR (root) and $UPDATE_LOG_DIR (root:$APP_USER, 0750)"
  fi
  if [[ "${AGENTOO_UPDATE_RUN:-0}" == "1" ]]; then
    log_info "[dry-run] update run: would leave $UPDATE_CONF_FILE alone"
  else
    log_info "[dry-run] would write $UPDATE_CONF_FILE (root 0644) if absent, from this checkout's origin and branch,"
    log_info "[dry-run]   or when UPDATE_REPO_URL / UPDATE_BRANCH are given"
  fi
  log_info "[dry-run] would write $UPDATE_ENV_FILE (root 0600) only if UPDATE_GITHUB_TOKEN or UPDATE_GIT_SSH_COMMAND is given,"
  log_info "[dry-run]   or an ssh origin's core.sshCommand is taken when update.conf is first derived from this checkout"
  log_info "[dry-run] would install $UPDATER_SRC to $UPDATE_LIBEXEC (root 0755, via a temp file and rename)"
  log_info "[dry-run] would write ${UPDATE_UNIT}.service/.path in $SYSTEMD_UNIT_DIR"
  if [[ "$UPDATE_ENABLE" == "1" ]]; then
    log_info "[dry-run] would enable and start ${UPDATE_UNIT}.path"
  else
    log_info "[dry-run] UPDATE_ENABLE=0: would disable ${UPDATE_UNIT}.path"
    log_info "[dry-run] UPDATE_ENABLE=0: would remove $UPDATE_TRIGGER_DIR and any pending trigger files in it (nothing else under $UPDATE_STATE_DIR)"
  fi
  while IFS= read -r unit; do
    [[ -n "$unit" ]] && log_info "[dry-run] would disable and remove the retired update-check unit $unit"
  done < <(legacy_check_units)
  log_info "[dry-run] would set UPDATE_CHECK_URL in $ENV_FILE from update.conf's repository and branch, only when"
  log_info "[dry-run]   $ENV_FILE has no such line and the repository is on GitHub"
  exit 0
fi

# The trigger directory belongs to APP_USER, which `--only update` may run
# before the backend step has created.
ensure_service_user "$APP_USER" "/home/$APP_USER"

# --- helpers --------------------------------------------------------------------

# write_root_file MODE DEST — content on stdin. A temp file beside DEST and a
# rename over it: a reader (the updater reading its config) never sees half a
# file, and the mode is right from the first byte,
# which matters for the token.
write_root_file() {
  local mode="$1" dest="$2" tmp
  tmp="$(mktemp)"
  cat >"$tmp"
  as_root install -m "$mode" -o root -g root "$tmp" "${dest}.new"
  as_root mv -f "${dest}.new" "$dest"
  rm -f "$tmp"
}

# strip_url_credentials and loggable_url are in lib/common.sh: whatever looks like
# a credential never reaches update.conf (world-readable), a log or the terminal,
# so every URL this step prints or stores goes through one of them first.

# The values below are written bare (KEY=VALUE) and read back by the updater
# without a shell, so they are held to a plain character set rather than
# quoted: nothing in them can be anything but data.
repo_url_ok() {
  local u="$1"
  [[ "$u" =~ ^[A-Za-z0-9._~:/@%+=,-]+$ ]] || return 1
  [[ "$u" =~ ^(https?|ssh|git)://[^/] || "$u" == file:///* || "$u" =~ ^/[^/] \
     || "$u" =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+: ]]
}
branch_ok() {
  local b="$1"
  [[ "$b" =~ ^[A-Za-z0-9._/-]+$ && "$b" != -* ]] || return 1
  git check-ref-format "refs/heads/$b" >/dev/null 2>&1
}

# user@host:path or ssh://...: a remote that git reaches over ssh.
url_is_ssh() {
  [[ "$1" == ssh://* || "$1" =~ ^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+: ]]
}
# GIT_SSH_COMMAND is run by git through `sh -c`, as root, by the updater. It is
# stored bare and read back as data, so it is held to a plain character set (the
# same one the updater requires): no quote, `;`, `|`, `&`, `$`, backtick,
# parenthesis or newline, nothing that would make it a script rather than a
# command line. A path with a space in it cannot be expressed; use one without.
ssh_command_ok() { [[ "$1" =~ ^[A-Za-z0-9\ ._/@:=,~+%-]+$ ]]; }

# KEY from the stored update.env (root-only, so read as root); empty if there is
# no file or no such key. Never printed anywhere: the callers keep it in a variable.
env_get() { as_root cat -- "$UPDATE_ENV_FILE" 2>/dev/null | sed -n "s/^$1=//p" | tail -n 1 || true; }

# KEY from the stored update.conf, last assignment wins; empty if there is no
# file yet (sed failing on it would otherwise abort under pipefail).
conf_get() { sed -n "s/^$1=//p" "$UPDATE_CONF_FILE" 2>/dev/null | tail -n 1 || true; }

# github_check_url REPO BRANCH — where a GitHub repository publishes version.json
# for BRANCH, in the form the backend's update check fetches; nothing, and
# status 1, for any other host or form. https://github.com/o/r(.git),
# ssh://[user@]github.com[:port]/o/r(.git) and [user@]github.com:o/r(.git).
#
# `refs/heads/` is what makes a branch with a slash in it (feature/x) a
# well-formed raw.githubusercontent.com path, where `<branch>/version.json`
# alone would be ambiguous. Owner, name and branch are checked against a plain
# character set before they go anywhere: update.conf is root-owned, but this
# builds a URL that the backend (a different account) will fetch.
#
# The body is a subshell, so the case-insensitive match (a host is, an owner and
# a name are only compared as written) cannot leak into the rest of the step.
github_check_url() (
  shopt -s nocasematch
  local repo="$1" branch="$2" owner name
  if [[ "$repo" =~ ^https://github\.com/([^/]+)/([^/]+)/?$ ]]; then
    owner="${BASH_REMATCH[1]}" name="${BASH_REMATCH[2]}"
  elif [[ "$repo" =~ ^ssh://([A-Za-z0-9._-]+@)?github\.com(:[0-9]+)?/([^/]+)/([^/]+)/?$ ]]; then
    owner="${BASH_REMATCH[3]}" name="${BASH_REMATCH[4]}"
  elif [[ "$repo" =~ ^([A-Za-z0-9._-]+@)?github\.com:([^/]+)/([^/]+)/?$ ]]; then
    owner="${BASH_REMATCH[2]}" name="${BASH_REMATCH[3]}"
  else
    return 1
  fi
  name="${name%.git}"
  [[ "$owner" =~ ^[A-Za-z0-9._-]+$ && "$name" =~ ^[A-Za-z0-9._-]+$ ]] || return 1
  [[ "$owner" != . && "$owner" != .. && "$name" != . && "$name" != .. ]] || return 1
  branch_ok "$branch" || return 1
  printf 'https://raw.githubusercontent.com/%s/%s/refs/heads/%s/version.json\n' "$owner" "$name" "$branch"
)

# --- directories ----------------------------------------------------------------
as_root install -d -o root -g root -m 0755 "$(dirname -- "$UPDATE_CONF_FILE")"
as_root install -d -o root -g root -m 0755 "$(dirname -- "$UPDATE_STATE_DIR")"
as_root install -d -o root -g root -m 0755 "$UPDATE_STATE_DIR"
# The API takes this directory's existence and writability as "updates are on",
# so it is only there while UPDATE_ENABLE=1; with 0 it is removed at the end.
if [[ "$UPDATE_ENABLE" == "1" ]]; then
  as_root install -d -o "$APP_USER" -g "$APP_USER" -m 0755 "$UPDATE_TRIGGER_DIR"
fi
as_root install -d -o root -g root -m 0755 "$(dirname -- "$UPDATE_LOG_DIR")"
# The service account reads the logs (the UI shows them) and nobody else needs to.
as_root install -d -o root -g "$APP_USER" -m 0750 "$UPDATE_LOG_DIR"
if [[ "$UPDATE_ENABLE" == "1" ]]; then
  log_ok "State in $UPDATE_STATE_DIR, trigger directory $UPDATE_TRIGGER_DIR, logs in $UPDATE_LOG_DIR"
else
  log_ok "State in $UPDATE_STATE_DIR, logs in $UPDATE_LOG_DIR"
fi

# --- update.conf ----------------------------------------------------------------
# Never during an update run: the updater is mid-way through an update that
# trusts this file, and a run that rewrote it would be redirecting itself.
derived_ssh=""   # core.sshCommand of the checkout, when update.conf is derived from it
if [[ "${AGENTOO_UPDATE_RUN:-0}" == "1" ]]; then
  log_info "Update run: leaving $UPDATE_CONF_FILE alone"
else
  # Read as the service account, which owns the checkout; root reading it would
  # trip git's dubious-ownership check.
  derived_repo="$(as_user "$APP_USER" git -C "$REPO_ROOT" config --get remote.origin.url 2>/dev/null || true)"
  derived_repo="$(strip_url_credentials "$derived_repo")"
  derived_branch="$(as_user "$APP_USER" git -C "$REPO_ROOT" symbolic-ref --short -q HEAD 2>/dev/null || true)"

  want_repo="$(strip_url_credentials "$UPDATE_REPO_URL")"
  want_branch="$UPDATE_BRANCH"
  if [[ -n "$UPDATE_REPO_URL" && "$want_repo" != "$UPDATE_REPO_URL" ]]; then
    log_warn "UPDATE_REPO_URL carried credentials; they are not stored in $UPDATE_CONF_FILE."
    log_warn "For a private repository use UPDATE_GITHUB_TOKEN (stored root-only in $UPDATE_ENV_FILE)."
  fi

  # What update.conf says now. Nothing here writes a credential into it, but it is
  # an operator's file and a hand edit can: the value as read is only ever
  # written back unchanged (stored_repo_raw); everything printed or compared is
  # the stripped one.
  stored_repo_raw="$(conf_get REPO_URL)"
  stored_repo="$(strip_url_credentials "$stored_repo_raw")"
  stored_branch="$(conf_get BRANCH)"
  if [[ "$stored_repo_raw" != "$stored_repo" ]]; then
    log_warn "The REPO_URL in $UPDATE_CONF_FILE carries credentials, and that file is readable by everyone."
    log_warn "Remove them from it; for a private repository use UPDATE_GITHUB_TOKEN (stored root-only in $UPDATE_ENV_FILE)."
  fi

  if [[ ! -f "$UPDATE_CONF_FILE" ]] || [[ -n "$want_repo" || -n "$want_branch" ]]; then
    # Explicit values win, then what is stored (an explicit change of one of the
    # two keeps the other), then what the checkout says.
    new_repo="${want_repo:-${stored_repo_raw:-$derived_repo}}"
    new_branch="${want_branch:-${stored_branch:-$derived_branch}}"
    shown_repo="$(strip_url_credentials "$new_repo")"

    # Something the operator asked for that cannot be stored is an error: they
    # are told, at once, and nothing is written. Something that only came from
    # the checkout (its origin, the branch it is on) is not theirs: git accepts
    # branch names this plain, bare-valued file cannot hold (fix+1, issue#42,
    # fonctionnalité), and one such branch must not abort an install that has
    # nothing to do with it, so it is a warning, like an origin that cannot be
    # told, and updates stay unconfigured until somebody says where from.
    if [[ -z "$new_repo" || -z "$new_branch" ]]; then
      log_warn "Cannot tell where updates should come from (origin URL '${shown_repo:-none}', branch '${new_branch:-none}')."
      log_warn "Updates stay unavailable until you say:  UPDATE_REPO_URL=<url> UPDATE_BRANCH=<branch> sudo $INSTALL_SH --only update"
    elif ! repo_url_ok "$new_repo"; then
      if [[ -n "$want_repo" ]]; then
        die "'$shown_repo' is not a repository URL this installer will store (https://, ssh://, git@host:path, an absolute path)."
      fi
      log_warn "'$shown_repo' is not a repository URL this installer will store (https://, ssh://, git@host:path, an absolute path); not configuring updates."
      log_warn "Updates stay unavailable until you say:  UPDATE_REPO_URL=<url> UPDATE_BRANCH=<branch> sudo $INSTALL_SH --only update"
    elif ! branch_ok "$new_branch"; then
      if [[ -n "$want_branch" ]]; then
        die "'$new_branch' is not a branch name this installer will store."
      fi
      log_warn "The branch '$new_branch' is not one this installer will store (letters, digits and . _ / - only); not configuring updates."
      log_warn "Updates stay unavailable until you say:  UPDATE_REPO_URL=<url> UPDATE_BRANCH=<branch> sudo $INSTALL_SH --only update"
    else
      # An ssh remote usually works for the checkout through its own
      # core.sshCommand (a deploy key). The updater asks the repository for the
      # branch tip as root too, and root needs that same command: take it now,
      # while the origin is being read from the checkout, and only for that.
      if url_is_ssh "$new_repo" && [[ "$new_repo" == "$derived_repo" ]]; then
        derived_ssh="$(as_user "$APP_USER" git -C "$REPO_ROOT" config --get core.sshCommand 2>/dev/null || true)"
      fi
      new_conf="$(printf '%s\n' \
        "# Managed by ${APP_NAME}'s installer (scripts/75-setup-updater.sh). Where one-click updates come from." \
        "# Root-owned on purpose: the updater refuses to run if this file, or the directory it is in, is" \
        "# writable by anyone else. Change it with:" \
        "#   UPDATE_REPO_URL=<url> UPDATE_BRANCH=<branch> sudo $INSTALL_SH --only update" \
        "REPO_URL=$new_repo" \
        "BRANCH=$new_branch" \
        "CHECKOUT=$REPO_ROOT" \
        "APP_USER=$APP_USER")"
      if [[ -f "$UPDATE_CONF_FILE" && "$(cat "$UPDATE_CONF_FILE")" == "$new_conf" ]]; then
        log_ok "$UPDATE_CONF_FILE already says $shown_repo ($new_branch)"
      else
        write_root_file 0644 "$UPDATE_CONF_FILE" <<<"$new_conf"
        log_ok "Updates follow $shown_repo ($new_branch); wrote $UPDATE_CONF_FILE"
      fi
    fi
  else
    # Stored and nothing explicit: keep it. A difference from what the checkout
    # says is worth a word, not an overwrite, because the stored value may be
    # exactly what the operator chose.
    stored_checkout="$(conf_get CHECKOUT)"; stored_user="$(conf_get APP_USER)"
    [[ -z "$derived_repo" || "$derived_repo" == "$stored_repo" ]] \
      || log_warn "This checkout's origin is $derived_repo but $UPDATE_CONF_FILE says $stored_repo; keeping the stored one."
    [[ -z "$derived_branch" || "$derived_branch" == "$stored_branch" ]] \
      || log_warn "This checkout is on '$derived_branch' but $UPDATE_CONF_FILE follows '$stored_branch'; keeping the stored one."
    [[ "$stored_checkout" == "$REPO_ROOT" ]] \
      || log_warn "$UPDATE_CONF_FILE names the checkout $stored_checkout, not $REPO_ROOT; keeping the stored one."
    [[ "$stored_user" == "$APP_USER" ]] \
      || log_warn "$UPDATE_CONF_FILE runs git as '$stored_user', not '$APP_USER'; keeping the stored one."
    log_ok "$UPDATE_CONF_FILE kept ($stored_repo, $stored_branch). Change it with UPDATE_REPO_URL / UPDATE_BRANCH."
  fi
fi

# --- update.env: what root needs to reach a private repository -------------------
# The token only ever comes from UPDATE_GITHUB_TOKEN, never from settings.env or
# the checkout, and goes only to a root-only file: the updater reads it as root
# and hands it to git for one fetch, off the command line. GIT_SSH_COMMAND, for an
# ssh remote, comes from UPDATE_GIT_SSH_COMMAND or, when update.conf was just
# derived from an ssh origin, from the checkout's core.sshCommand (above); never
# during an update run, like update.conf, because that run is mid-way through an
# update that trusts this file. A value that is not given leaves what is stored
# alone; to drop one, edit or delete the file.
new_token="$UPDATE_GITHUB_TOKEN"
new_ssh=""
if [[ "${AGENTOO_UPDATE_RUN:-0}" == "1" ]]; then
  [[ -z "$UPDATE_GIT_SSH_COMMAND" ]] || log_info "Update run: leaving GIT_SSH_COMMAND in $UPDATE_ENV_FILE alone"
else
  new_ssh="${UPDATE_GIT_SSH_COMMAND:-$derived_ssh}"
fi
if [[ -n "$new_token" ]]; then
  [[ "$new_token" =~ ^[A-Za-z0-9_.~+/=-]+$ ]] \
    || die "UPDATE_GITHUB_TOKEN does not look like a token (letters, digits and _ . ~ + / = - only)."
fi
if [[ -n "$new_ssh" ]] && ! ssh_command_ok "$new_ssh"; then
  if [[ -n "$UPDATE_GIT_SSH_COMMAND" ]]; then
    die "UPDATE_GIT_SSH_COMMAND is not something this installer will store (letters, digits, spaces and . _ / @ : = , ~ + % - only; no quotes or shell syntax)."
  fi
  log_warn "This checkout's core.sshCommand is not something this installer will store (it has quotes or shell syntax); not copying it."
  log_warn "Updates from an ssh remote need:  UPDATE_GIT_SSH_COMMAND='ssh -i <key file>' sudo $INSTALL_SH --only update"
  new_ssh=""
fi
if [[ -n "$new_token" || -n "$new_ssh" ]]; then
  env_token="${new_token:-$(env_get GITHUB_TOKEN)}"
  env_ssh="${new_ssh:-$(env_get GIT_SSH_COMMAND)}"
  {
    [[ -z "$env_token" ]] || printf 'GITHUB_TOKEN=%s\n' "$env_token"
    [[ -z "$env_ssh" ]] || printf 'GIT_SSH_COMMAND=%s\n' "$env_ssh"
  } | write_root_file 0600 "$UPDATE_ENV_FILE"
  if [[ -n "$new_token" ]]; then
    log_ok "Stored the GitHub token in $UPDATE_ENV_FILE (root only, 0600)"
    stored_url="$(conf_get REPO_URL)"
    if [[ -n "$stored_url" && "$stored_url" != https://github.com/* ]]; then
      log_warn "The token is only sent to https://github.com/ repositories; $stored_url is not one."
    fi
  fi
  [[ -z "$new_ssh" ]] || log_ok "Stored the ssh command for the repository in $UPDATE_ENV_FILE (root only, 0600)"
  unset env_token env_ssh
elif [[ -f "$UPDATE_ENV_FILE" ]]; then
  if [[ -n "$(env_get GITHUB_TOKEN)" ]]; then
    log_ok "Keeping the GitHub token already in $UPDATE_ENV_FILE"
  else
    log_ok "Keeping what is already in $UPDATE_ENV_FILE"
  fi
fi

# --- the update check's source ----------------------------------------------------
# The backend's hourly check (backend/src/features/updates/) reads a version.json
# from UPDATE_CHECK_URL, and by default from the project's own repository. An
# install from a fork, or from another branch (bootstrap.sh --branch), would then
# be told about a release it will not get. So when update.conf names a GitHub
# repository, the URL of that repository's version.json on that branch is put in
# the install's .env, through env_set like every other generated setting.
#
# Only ever added, never changed: a line that is already in .env (the operator's
# own, a mock server for development, a private URL with a token in it) is theirs,
# blank or not. A repository that is not on GitHub is left alone as well, and the
# check keeps reading the project's default; that is said here and in the summary.
#
# .env is read by the services when they start. This step runs after the backend
# one, so a value written now is picked up the next time the API and the worker
# start (the next update, a reboot, or a restart by hand), not by the processes
# already running.
# Stripped first, before it is matched or printed: update.conf is read as the
# operator left it, and a credential in a hand-edited REPO_URL must neither hide a
# GitHub repository from the match nor reach the terminal or the install log.
check_repo="$(strip_url_credentials "$(conf_get REPO_URL)")"
check_branch="$(conf_get BRANCH)"
if [[ -z "$check_repo" || -z "$check_branch" ]]; then
  log_info "No update source is configured, so UPDATE_CHECK_URL is left alone: the update check reads the project's own version.json."
elif [[ -e "$ENV_FILE" && ! -r "$ENV_FILE" ]]; then
  log_warn "Cannot read $ENV_FILE, so UPDATE_CHECK_URL is left alone."
else
  check_url="$(github_check_url "$check_repo" "$check_branch" || true)"
  current_check_url=""
  has_check_url=0
  if [[ -r "$ENV_FILE" ]] && grep -qE '^[[:space:]]*UPDATE_CHECK_URL=' "$ENV_FILE"; then
    has_check_url=1
    current_check_url="$(sed -n 's/^[[:space:]]*UPDATE_CHECK_URL=//p' "$ENV_FILE" | tail -n 1 | tr -d "\"'")"
  fi

  if (( has_check_url )); then
    if [[ -z "$current_check_url" ]]; then
      log_ok "UPDATE_CHECK_URL is present but blank in $ENV_FILE; leaving it (the update check reads the project's own version.json)."
    elif [[ -n "$check_url" && "$current_check_url" != "$check_url" ]]; then
      log_warn "UPDATE_CHECK_URL in $ENV_FILE is $(loggable_url "$current_check_url"), but updates follow $check_repo ($check_branch); keeping it."
      log_warn "To follow the repository instead, delete that line and run:  sudo $INSTALL_SH --only update"
    else
      log_ok "UPDATE_CHECK_URL is already set in $ENV_FILE; leaving it."
    fi
  elif [[ -n "$check_url" ]]; then
    env_set "$ENV_FILE" UPDATE_CHECK_URL "$check_url"
    env_fix_owner "$ENV_FILE"
    log_ok "The update check follows $check_repo ($check_branch): set UPDATE_CHECK_URL in $ENV_FILE"
    log_info "The API and the worker read .env when they start, so this takes effect the next time they do (the next update, a reboot, or a restart)."
  else
    log_warn "Updates follow $check_repo, which is not on GitHub, so UPDATE_CHECK_URL is not set: the update check reads the project's own version.json,"
    log_warn "and will announce releases of the project, not of $check_repo. To follow it, set UPDATE_CHECK_URL in $ENV_FILE to a URL that serves its version.json."
  fi
fi
unset check_repo check_branch check_url current_check_url has_check_url

# --- the updater ----------------------------------------------------------------
# Written beside its destination and renamed into place. The updater may be the
# very process running this step, and bash reads a script as it executes it:
# overwriting that file in place would change the program under a running copy,
# while a rename leaves the running copy on the old, intact inode.
libexec_dir="$(dirname -- "$UPDATE_LIBEXEC")"
as_root install -d -o root -g root -m 0755 "$libexec_dir"
as_root install -m 0755 -o root -g root "$UPDATER_SRC" "${libexec_dir}/.$(basename -- "$UPDATE_LIBEXEC").new"
as_root mv -f "${libexec_dir}/.$(basename -- "$UPDATE_LIBEXEC").new" "$UPDATE_LIBEXEC"
log_ok "Installed the updater at $UPDATE_LIBEXEC"

# --- units ----------------------------------------------------------------------
# write_unit FILE — content on stdin; rewritten only when it differs.
write_unit() {
  local file="$1" unit tmp
  unit="$SYSTEMD_UNIT_DIR/$file"
  tmp="$(mktemp)"
  cat >"$tmp"
  if [[ -f "$unit" ]] && cmp -s "$tmp" "$unit"; then
    log_debug "$unit is up to date"
  else
    as_root install -d -o root -g root -m 0755 "$SYSTEMD_UNIT_DIR"
    as_root install -m 0644 -o root -g root "$tmp" "$unit"
    log_ok "Wrote $unit"
  fi
  rm -f "$tmp"
}

# TimeoutStartSec: a oneshot's start only completes when its process does, so
# this is the longest an update (waiting for turns to drain, up to 30 minutes by
# default, plus the whole install) may take before systemd kills it.
# StandardInput=null: nothing can answer a prompt here, and the installer is
# started with --yes. The leading '-' on ExecStartPre makes a failed rm
# harmless. It removes the trigger first so the .path unit does not fire again
# for a request that is already being served; a request that arrives during the
# run simply runs once more afterwards, finds nothing to do, and says so.
write_unit "${UPDATE_UNIT}.service" <<UNIT
# Managed by ${APP_NAME}'s installer (scripts/75-setup-updater.sh).
[Unit]
Description=${APP_NAME} one-click update (fast-forward the checkout, drain, run the installer)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=root
StandardInput=null
Environment=NO_COLOR=1
Environment=APP_NAME=${APP_NAME}
ExecStartPre=-/bin/rm -f ${UPDATE_TRIGGER_DIR}/update
ExecStart=${UPDATE_LIBEXEC} run
TimeoutStartSec=3h
SyslogIdentifier=${UPDATE_UNIT}
UNIT

write_unit "${UPDATE_UNIT}.path" <<UNIT
# Managed by ${APP_NAME}'s installer (scripts/75-setup-updater.sh).
[Unit]
Description=Start ${APP_NAME}'s update when the UI asks for one

[Path]
PathExists=${UPDATE_TRIGGER_DIR}/update
Unit=${UPDATE_UNIT}.service

[Install]
WantedBy=multi-user.target
UNIT

# --- the retired update-check units -------------------------------------------------
# A pre-release build of one-click updates ran its own hourly check as a timer and
# a service of their own. The backend's check replaced it, so they are taken down:
# timer and path first, so nothing starts the service again, then the service
# (a check is a short oneshot that never runs this installer, so stopping it
# interrupts nothing that matters), then the files. Nothing to do, and nothing
# said, on a box that never had them, which is what makes a second run a no-op.
retired_units=()
while IFS= read -r unit; do
  [[ -n "$unit" ]] && retired_units+=("$unit")
done < <(legacy_check_units)
if (( ${#retired_units[@]} )); then
  for unit in "${retired_units[@]}"; do
    as_root systemctl disable --now "$unit" || log_warn "Could not disable $unit."
    as_root rm -f -- "$SYSTEMD_UNIT_DIR/$unit"
  done
  log_ok "Removed the retired update-check units (${retired_units[*]}); the backend's own check replaced them"
fi
unset retired_units

as_root systemctl daemon-reload

# The service is only ever started by its .path unit; that is what gets
# enabled. `enable --now` on one already running is a no-op, which is what
# makes this safe to run from inside an update.
if [[ "$UPDATE_ENABLE" == "1" ]]; then
  svc_enable_now "${UPDATE_UNIT}.path"
  log_ok "One-click updates are on: Update now in the web UI (System > Updates) starts ${UPDATE_UNIT}.service"
else
  as_root systemctl disable --now "${UPDATE_UNIT}.path" || log_warn "Could not disable ${UPDATE_UNIT}.path."
  # After the unit is off, so a request that lands in between is never served,
  # and only trigger/: status.json, installed.json and the logs are the record of
  # past runs and stay. --one-file-system and no symlink following
  # (rm's own rule) keep the removal inside that one directory, which the app
  # user can write into.
  if [[ -e "$UPDATE_TRIGGER_DIR" || -L "$UPDATE_TRIGGER_DIR" ]]; then
    as_root rm -rf --one-file-system -- "$UPDATE_TRIGGER_DIR"
    log_ok "Removed the trigger directory $UPDATE_TRIGGER_DIR and any pending requests in it"
  else
    log_ok "No trigger directory at $UPDATE_TRIGGER_DIR (already removed)"
  fi
  log_ok "One-click updates are off (UPDATE_ENABLE=0). Turn them on with:  UPDATE_ENABLE=1 sudo $INSTALL_SH --only update"
fi
