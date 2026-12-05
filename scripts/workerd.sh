#!/bin/sh
# Serve the CMS on plain workerd, without a resident Node/Miniflare process.
#
# Run `npm run selfhost:build` (scripts/build-workerd.mjs) first; it writes
# config.capnp. In the Docker image, docker/entrypoint.sh does that and then
# execs this script as the container's main process. It:
#   - starts workerd and exits with workerd's status if workerd exits (let
#     Docker or systemd restart it);
#   - with RESIZE_PORT set, runs docker/resize.mjs, the small thumbnail service
#     behind the IMAGE_RESIZER binding, and restarts it if it exits. Build with
#     the same RESIZE_PORT, which binds IMAGE_RESIZER to it;
#   - POSTs to workerd's cron socket (CRON_PORT, default 8788) every
#     CRON_SECONDS (default 300, aligned to the clock like the "*/5 * * * *"
#     trigger), running the scheduled jobs; CRON_SECONDS=0 turns this off;
#   - on SIGUSR2, restarts workerd in place (docker/memory-check.sh sends it);
#   - on SIGTERM or SIGINT, stops workerd and exits.
# It reads these settings from its environment, not from .env.
set -eu
cd "$(dirname "$0")/.."

resize_port=${RESIZE_PORT:-}
cron_port=${CRON_PORT:-8788}
cron_seconds=${CRON_SECONDS:-300}
workerd=$(node -p "require('workerd').default")

wpid=""
cpid=""
rpid=""
action=""
trap 'action=restart; kill -TERM "$wpid" 2>/dev/null || true' USR2
trap 'action=stop; kill -TERM "$wpid" 2>/dev/null || true' TERM INT

start_workerd() {
  "$workerd" serve --experimental config.capnp &
  wpid=$!
}

# The jobs run inside workerd; node only makes the request and exits.
if [ "$cron_seconds" -gt 0 ]; then
  (
    while :; do
      sleep $(( cron_seconds - $(date +%s) % cron_seconds ))
      node -e "fetch('http://127.0.0.1:$cron_port/', { method: 'POST' })
        .then((r) => console.log('[cron] scheduled jobs', r.ok ? 'ok' : 'HTTP ' + r.status))
        .catch((e) => console.error('[cron] scheduled jobs failed:', e.message))" || true
    done
  ) &
  cpid=$!
fi

if [ -n "$resize_port" ]; then
  (
    trap 'kill "$node_pid" 2>/dev/null || true; exit 0' TERM
    while :; do
      RESIZE_PORT=$resize_port node docker/resize.mjs &
      node_pid=$!
      code=0
      wait "$node_pid" || code=$?
      echo "Thumbnail service exited (status $code); restarting" >&2
      sleep 1
    done
  ) &
  rpid=$!
fi

start_workerd
echo "0xCMS serving on workerd (pid $wpid)${CANONICAL_ORIGIN:+, served as $CANONICAL_ORIGIN}; scheduled jobs every ${cron_seconds}s"

while :; do
  # A trapped signal interrupts wait; wait again for workerd to finish exiting.
  status=0
  wait "$wpid" || status=$?
  if [ -n "$action" ]; then
    wait "$wpid" 2>/dev/null || true
  fi
  case $action in
    restart)
      action=""
      start_workerd
      echo "Restarted the workerd runtime (pid $wpid)"
      ;;
    stop)
      kill $cpid $rpid 2>/dev/null || true
      exit 0
      ;;
    *)
      echo "workerd exited with status $status" >&2
      kill $cpid $rpid 2>/dev/null || true
      exit "$status"
      ;;
  esac
done
