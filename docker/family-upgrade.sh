#!/usr/bin/env bash
# One-time upgrade for the stock self-hosted Compose deployment. See
# docs/install/raspberry-pi.md before preparing or rolling back a site.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
fail() { echo "$*" >&2; exit 1; }

action=${1:-check}
case "$action" in
  check|prepare|activate|rollback) ;;
  *) fail 'Usage: bash docker/family-upgrade.sh check|prepare|activate|rollback' ;;
esac

[[ -f compose.yaml && -f cms.env && -f .env ]] || fail 'Expected compose.yaml, cms.env and .env in the checkout.'
if [[ -n ${COMPOSE_FILE:-} ]] || grep -qE '^[[:space:]]*COMPOSE_FILE=' .env; then
  fail 'This script requires the standard Compose file selection.'
fi
# Lock the checkout across check, prepare and switch operations.
exec 9<compose.yaml
flock -n 9 || fail 'Another family upgrade is in progress.'
state=.family-upgrade
override=compose.override.yaml
for file in compose.override.yml docker-compose.override.yaml docker-compose.override.yml; do
  [[ ! -e "$file" ]] || fail "Existing $file requires manual review."
done
if [[ "$action" != rollback ]]; then
  [[ ! -e "$override" && ! -L "$override" ]] || fail "Existing $override requires manual review."
fi

mounted_volume() {
  docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/.wrangler/state"}}{{.Name}}{{end}}{{end}}' "$1"
}
assert_idle() {
  local users
  users=$(docker ps -q --filter "volume=$1")
  [[ -z "$users" ]] || fail "A running container is using volume $1."
}
check_binding() {
  # Check the effective Compose mount before recreating the service. The
  # rendered configuration includes secrets, so only pipe it to a local parser.
  local expected=$1
  shift
  docker compose "$@" config --format json | docker run --rm -i --network none --entrypoint node "$image" -e '
    const config = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const cms = config.services.cms;
    const mount = cms.volumes.find(v => v.target === "/app/.wrangler/state");
    if (mount?.source !== "cms-state" || config.volumes[mount.source].name !== process.argv[1]
      || cms.image !== process.argv[2] || cms.environment.BASE_URL !== process.argv[3]) {
      throw Error("Compose volume, image or site origin differs from the expected deployment.");
    }
  ' "$expected" "$tag" "$origin"
}
start_volume() {
  docker compose up -d --force-recreate --no-build --pull never cms
  local service
  service=$(docker compose ps -q cms)
  [[ -n "$service" && $(mounted_volume "$service") == "$1" ]] || fail 'Check the CMS state mount before reopening traffic.'
  echo "CMS started on $1. Check docker compose logs --tail 30 cms and /admin/sub-accounts/setup."
}

if [[ "$action" == activate || "$action" == rollback ]]; then
  [[ -f "$state/ready" ]] || fail 'No verified upgrade is pending.'
  source_volume=$(<"$state/original")
  target=$(<"$state/target")
  image=$(<"$state/image")
  tag=$(<"$state/tag")
  origin=$(<"$state/origin")
  docker volume inspect "$source_volume" "$target" >/dev/null
  [[ $(docker image inspect -f '{{.Id}}' "$tag") == "$image" ]] || fail 'The CMS image changed since preparation.'
  check_binding "$source_volume" -f compose.yaml
  if [[ "$action" == rollback ]]; then
    cmp -s "$state/override" "$override" || fail 'The current override differs from the prepared upgrade.'
    assert_idle "$source_volume"
    echo 'Rolling back discards access to changes made after activation. The upgraded volume is retained.'
    mv "$override" "$state/rolled-back.yaml"
    start_volume "$source_volume"
  else
    container=$(<"$state/container")
    [[ $(docker compose ps -a -q cms) == "$container" ]] || fail 'The source container changed. Prepare a new copy.'
    [[ $(docker inspect -f '{{.State.FinishedAt}}' "$container") == "$(<"$state/ready")" ]] || fail 'The original CMS restarted. Prepare a new copy.'
    assert_idle "$source_volume"
    assert_idle "$target"
    check_binding "$target" -f compose.yaml -f "$state/override"
    # An exclusive copy keeps an operator's existing override safe.
    (set -C; cat "$state/override" > "$override")
    check_binding "$target"
    start_volume "$target"
  fi
  exit 0
fi

[[ ! -e "$state" ]] || fail "Review $state from a previous attempt before preparing another copy."
container=$(docker compose ps -q cms)
[[ "$container" =~ ^[0-9a-f]{12,64}$ ]] || fail 'Expected one running cms service.'
source_volume=$(mounted_volume "$container")
[[ -n "$source_volume" ]] || fail 'Expected a named CMS state volume.'
image=$(docker inspect -f '{{.Image}}' "$container")
tag=$(docker inspect -f '{{.Config.Image}}' "$container")
origin=$(docker exec "$container" node -p 'process.env.BASE_URL')
[[ $(docker image inspect -f '{{.Id}}' "$tag") == "$image" ]] || fail 'The image tag changed since startup.'
check_binding "$source_volume"
echo "Site $origin, source volume $source_volume, image $tag"
docker run --rm --network none -v "$source_volume:/original:ro" --entrypoint sh "$image" -ec '
  test -d /original/v3/d1/miniflare-D1DatabaseObject
  test -f migrations/0022_family_page_policy.sql
  du -sh /original
  df -h /original
'

# Docker creates a disposable /app/.wrangler/state for each run. The image
# supplies its own migrations and Wrangler. Mount just the two checkout tools.
migrate() {
  docker run --rm --network none \
    -v "$PWD/tools/cutover.mjs:/app/tools/cutover.mjs:ro" \
    -v "$PWD/docker/family-upgrade.mjs:/app/docker/family-upgrade.mjs:ro" \
    -v "$1" --entrypoint sh "$image" -ec '
      node_modules/.bin/wrangler d1 migrations apply DB --local --force >/dev/null
      node docker/family-upgrade.mjs "$1"
    ' sh "$action"
}
if [[ "$action" == check ]]; then
  migrate "$source_volume:/original:ro"
  echo 'Layout and fresh migrations passed. Check free space for the full clone and a second private DB.'
  exit 0
fi

target="cms-family-$(date -u +%Y%m%dT%H%M%SZ)-$$"
if docker volume inspect "$target" >/dev/null 2>&1; then fail 'Target volume already exists.'; fi
docker volume create "$target" >/dev/null
backup=$(mktemp -d "$HOME/cms-family-config.XXXXXXXX")
cp .env cms.env compose.yaml "$backup/"
echo "Configuration backup $backup. Original volume $source_volume. New volume $target."
mkdir "$state"
echo "$source_volume" > "$state/original"
echo "$target" > "$state/target"
echo "$container" > "$state/container"
echo "$tag" > "$state/tag"
echo "$image" > "$state/image"
echo "$origin" > "$state/origin"
cat > "$state/override" <<YAML
volumes:
  cms-state:
    external: true
    name: $target
YAML
check_binding "$target" -f compose.yaml -f "$state/override"
restart_original() {
  echo 'Preparation failed. Restarting the original CMS.' >&2
  docker start "$container" >/dev/null || echo 'Check docker compose ps and restart the original CMS manually.' >&2
}
trap restart_original EXIT
docker compose stop cms
assert_idle "$source_volume"
finished=$(docker inspect -f '{{.State.FinishedAt}}' "$container")
docker run --rm --network none --user 0:0 -v "$source_volume:/original:ro" -v "$target:/clone" \
  --entrypoint sh "$image" -ec 'test -z "$(ls -A /clone)" && cp -a /original/. /clone/'
migrate "$target:/clone"
assert_idle "$source_volume"
echo "$finished" > "$state/ready"
trap - EXIT
echo 'READY. The CMS is stopped. Run bash docker/family-upgrade.sh activate or cancel with docker compose start cms.'
