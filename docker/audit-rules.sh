#!/bin/sh
# Print auditd rules that record people opening this CMS's data on the host:
# the D1 SQLite files (and the KV and R2 state beside them) in the data volume,
# the nightly snapshots, and cms.env with its secrets and PII keyring.
#
#   sh ~/worker-cms/docker/audit-rules.sh [snapshot-folder] \
#     | sudo tee /etc/audit/rules.d/60-cms-worker-cms.rules
#
# snapshot-folder defaults to ~/cms-snapshots, as in d1-snapshot.sh; pass the
# folder this checkout's snapshot cron job writes to. The container must be
# running, because the volume path is read from it.
# See docs/audit/runbooks/host-database-access-logging.md.
set -eu
cd "$(dirname "$0")/.."

snapshots=${1:-$HOME/cms-snapshots}

container=$(docker compose ps -q cms)
if [ -z "$container" ]; then
  echo "The CMS container is not running; start it so its data volume can be found." >&2
  exit 1
fi
volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/.wrangler/state"}}{{.Source}}{{end}}{{end}}' "$container")
if [ -z "$volume" ]; then
  echo "The CMS container has no volume at /app/.wrangler/state." >&2
  exit 1
fi

# Only people's processes (auid set): the CMS reads and writes these constantly
# from inside the container, which has no auid.
rule() {
  echo "-a always,exit -F $1=$2 -F perm=rwa -F auid!=unset -k $3"
}

echo "# CMS checkout $PWD, generated $(date '+%F %T') by docker/audit-rules.sh"
rule dir "$volume" cms-db
if [ -d "$snapshots" ]; then
  rule dir "$(cd "$snapshots" && pwd)" cms-db
else
  echo "# No snapshot folder at $snapshots; rerun with the right folder once it exists."
  echo "No snapshot folder at $snapshots; its rule is left out." >&2
fi
rule path "$PWD/cms.env" cms-secrets
