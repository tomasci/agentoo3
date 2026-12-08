#!/usr/bin/env bash
# Stand-in for the checkout's install.sh, as the updater test's "release". It
# does not install anything: it records how it was started, then reports the
# way the real one does (through scripts/lib/common.sh's own update_status) and
# ends the way $FAKE_DIR/install-mode says.
set -Eeuo pipefail
{
  printf 'args=%s\n' "$*"
  printf 'update_run=%s protocol=%s owner=%s node_drain=%s app_user=%s no_color=%s\n' \
    "${AGENTOO_UPDATE_RUN:-}" "${AGENTOO_UPDATE_PROTOCOL:-}" "${AGENTOO_DRAIN_OWNER:-}" \
    "${NODE_DRAIN:-}" "${APP_USER:-}" "${NO_COLOR:-}"
  printf 'status=%s\n' "${AGENTOO_UPDATE_STATUS:-}"
  printf 'github_token=%s\n' "${GITHUB_TOKEN:+LEAKED}"
  if [[ -e /proc/self/fd/9 ]]; then echo "fd9=open"; else echo "fd9=closed"; fi
  printf 'head=%s\n' "$(git -C "$(dirname "$0")" rev-parse HEAD 2>/dev/null || true)"
  echo "---"
} >>"$FAKE_DIR/installer.log"
printf '%s\tinstaller\tstart\n' "$(jq -r .phase "$AGENTOO_UPDATE_STATUS")" >>"$FAKE_DIR/calls.log"

# shellcheck source=/dev/null
. "$COMMON_SH"

mode="$(cat "$FAKE_DIR/install-mode" 2>/dev/null || echo ok)"
update_status '.step = "backend"'
echo "fake installer: mode=$mode"
case "$mode" in
  ok)
    update_status '.phase = "migrating" | .pastMigration = true'
    update_status '.phase = "restarting"'
    ;;
  chatty)
    # what a careless step might print: a URL with credentials, tokens
    echo "cloning https://deploy:S3CRETPASS@example.com/x.git"
    echo "token ghp_ABCDEF0123456789 and github_pat_11AAAA_bbbb"
    echo "Authorization: Basic eC1hY2Nlc3MtdG9rZW46c2VjcmV0"
    update_status '.phase = "migrating" | .pastMigration = true'
    ;;
  fail_before)
    echo "fake installer: boom before the migration" >&2
    exit 1
    ;;
  fail_after)
    update_status '.phase = "migrating" | .pastMigration = true'
    echo "fake installer: boom after the migration" >&2
    exit 1
    ;;
  heartbeat)
    jq -r .heartbeatAt "$AGENTOO_UPDATE_STATUS" >"$FAKE_DIR/heartbeat-before"
    sleep 3
    jq -r .heartbeatAt "$AGENTOO_UPDATE_STATUS" >"$FAKE_DIR/heartbeat-after"
    update_status '.phase = "migrating" | .pastMigration = true'
    ;;
  term)
    # A stop request arriving mid-install: the test wrote the updater's pid.
    kill -TERM "$(cat "$FAKE_DIR/updater.pid")"
    sleep 1
    ;;
  *) echo "unknown mode $mode" >&2; exit 2 ;;
esac
