# Sourced by every fake. One line per interesting call in $FAKE_DIR/calls.log:
#
#   <status.json phase at the time> <TAB> <name> <TAB> <arguments>
#
# so a test can assert both what was called and in which phase of the run.
#
# The updater runs one of its git calls as root under `env -i`, so none of the
# harness variables (FAKE_DIR, FAKE_STATUS, FAKE_REAL_GIT) reach it. They are
# found again from where this file is: the sandbox keeps the fakes in <root>/bin
# and its state in <root>/fakestate, and readyBox() leaves the two paths that are
# not derivable from that in files there.
if [[ -z "${FAKE_DIR:-}" ]]; then
  FAKE_DIR="$(dirname "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)")/fakestate"
fi
[[ -n "${FAKE_REAL_GIT:-}" ]] || FAKE_REAL_GIT="$(cat "$FAKE_DIR/real-git" 2>/dev/null || true)"
[[ -n "${FAKE_STATUS:-}" ]] || FAKE_STATUS="$(cat "$FAKE_DIR/status-path" 2>/dev/null || true)"

_fake_phase() {
  jq -r '.phase // "-"' "$FAKE_STATUS" 2>/dev/null || printf -- '-'
}
_fake_log() {
  local name="$1"; shift
  mkdir -p "$FAKE_DIR"
  printf '%s\t%s\t%s\n' "$(_fake_phase)" "$name" "$*" >>"$FAKE_DIR/calls.log"
}
# A compact snapshot of status.json (phase, pastMigration, step) at a labelled
# moment, one line each in $FAKE_DIR/status-trace.log.
_fake_snapshot() {
  mkdir -p "$FAKE_DIR"
  printf '%s\t%s\n' "$1" "$(jq -c '{phase, pastMigration, step}' "$FAKE_STATUS" 2>/dev/null || echo null)" \
    >>"$FAKE_DIR/status-trace.log"
}
