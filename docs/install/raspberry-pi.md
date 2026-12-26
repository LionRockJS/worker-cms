# Self-host on a Raspberry Pi (Ubuntu)

This sets up a Raspberry Pi running Ubuntu Server to serve the CMS on the local
network at `https://cms.local`. The CMS runs in Docker from the published image
`ghcr.io/lionrockjs/0xcms`, behind nginx on the host, which terminates HTTPS
with a self-signed certificate.

Tested on a Raspberry Pi 4 (8 GB) with Ubuntu 26.10. Ubuntu's Raspberry Pi
kernel uses 48-bit virtual addresses, which workerd needs. Raspberry Pi OS
kernels for the Pi 4 use 39-bit addresses, and workerd aborts on them with
"TCMalloc assumes a 48-bit virtual address space", inside Docker too.

Run every command on the Pi as the user you sign in with, unless it says
otherwise.

## 1. First boot

The first boot runs cloud-init. The Wi-Fi settings take effect on the second
boot.

The CMS is reached as `<hostname>.local`, so set the hostname to `cms` (or
check it with `hostnamectl`) if you want `cms.local`.

## 2. Packages

```bash
sudo apt update && sudo apt install -y nginx avahi-daemon docker.io docker-compose-v2
sudo systemctl enable --now avahi-daemon
sudo usermod -aG docker "$USER"
```

Avahi announces `<hostname>.local` on the network. Log out and back in after
`usermod`; until then `docker` fails with "permission denied".

Node is not needed for the CMS container itself (the image brings its own), but
install it with `nvm` and `pm2` if you run host-side Node tools (such as
`npm run apple:client-secret`) or manage self-hosted plugins/services on the Pi.

### Node (nvm) and PM2

Install `nvm` and the current LTS release of Node:

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
source ~/.nvm/nvm.sh
nvm install --lts
```

Install `pm2` globally and register its systemd startup unit (run the `sudo`
command that `pm2 startup` prints, then save your process list with `pm2 save`
once processes are running):

```bash
npm install -g pm2
pm2 startup
```

Make PM2 wait for Docker at boot. Self-hosted plugins listen on `172.17.0.1`,
which exists only while Docker runs, and Docker itself waits for the clock
(section 3), so a fixed delay can be too short. Replace `<username>` with the
user PM2 runs as:

```bash
sudo mkdir -p /etc/systemd/system/pm2-<username>.service.d
printf '[Unit]\nWants=network-online.target\nAfter=network-online.target time-sync.target docker.service\n' | sudo tee /etc/systemd/system/pm2-<username>.service.d/wait-for-boot.conf
sudo systemctl daemon-reload
```

If you added the earlier `ExecStartPre=/bin/sleep 30` override, remove it with
`sudo systemctl edit pm2-<username>`; it is no longer needed.

After a reboot, wait until `systemctl is-active pm2-<username>` prints `active`
before you run any `pm2` command. Even `pm2 ls` starts a PM2 daemon if none is
running, and the service then fails with "New main PID … does not belong to
service": the processes may run, but systemd does not manage them. To hand them
back (they stop for a few seconds):

```bash
pm2 kill
sudo systemctl reset-failed pm2-<username>
sudo systemctl start pm2-<username>
```

## 3. Start Docker after the clock is set

The Pi has no battery-backed clock, so it boots with a stale date until chrony
corrects it, about a minute after boot. Without this, the CMS starts with the
wrong time: sessions issued then are already expired once the clock jumps, and
early audit entries carry the wrong date.

```bash
sudo systemctl enable chrony-wait.service
sudo mkdir -p /etc/systemd/system/docker.service.d
printf '[Unit]\nWants=time-sync.target\nAfter=time-sync.target\n' | sudo tee /etc/systemd/system/docker.service.d/wait-for-time.conf
sudo systemctl daemon-reload
```

`chrony-wait` gives up after three minutes, so with no network Docker still
starts, later.

## 4. Deployment files

The image comes from the registry. The checkout provides `compose.yaml`, the
nginx site and the settings template.

```bash
git clone --branch development https://github.com/LionRockJS/worker-cms.git ~/worker-cms
cd ~/worker-cms
```

## 5. Settings

```bash
cd ~/worker-cms
echo "BASE_URL=https://cms.local" > .env
cp cms.env.example cms.env && chmod 600 cms.env
sed -i "s/^JWT_SECRET=$/JWT_SECRET=$(openssl rand -hex 32)/" cms.env
nano cms.env
```

`.env` holds `BASE_URL`, the origin browsers use. It must be `https`: the
server refuses a plain-`http` origin other than localhost, and the session
cookies are `Secure`. `cms.env` holds the secrets and settings passed to the
CMS; both files are gitignored and neither is part of the image.

In `cms.env`, uncomment `ENABLED_PROVIDERS` and the lines for your OAuth
provider, and register `https://cms.local/auth/callback` with it. GitHub and
Microsoft accept a `.local` callback; Google and Apple require a public domain
(see [Public address with a Cloudflare Tunnel](#public-address-with-a-cloudflare-tunnel)).
The comments in `cms.env.example` link to each provider's registration page.

Also uncomment `AUDIT_BUCKET_NAME`. It turns on the audit archive: every five
minutes the CMS seals audit events into a local R2 bucket in the data volume,
then prunes them from the database once their retention window passes.
Without it the audit log keeps growing and `/admin/audit/review` reports
"Events waiting with nowhere to go". Pick the name once; changing it later
starts an empty bucket and the earlier seals no longer verify.

### Optional vulnerability disclosure contact

To publish `/.well-known/security.txt`, set both values in `cms.env` (or under
`[vars]` in the deployed Wrangler configuration). Replace the examples with
a monitored mailto URI or HTTPS reporting URL and a future UTC timestamp.

```ini
SECURITY_TXT_CONTACT="mailto:security@example.org"
SECURITY_TXT_EXPIRES="2027-06-01T00:00:00Z"
```

Renew before expiry. Missing, invalid or expired settings return 404.
After changing an existing installation, run `docker compose up -d` with
the same deployment settings and check the public URL with
`curl -i https://cms.example.org/.well-known/security.txt`.

## 6. HTTPS and nginx

```bash
sudo openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 825 \
  -subj "/CN=cms.local" -addext "subjectAltName=DNS:cms.local" \
  -addext "extendedKeyUsage=serverAuth" -addext "keyUsage=digitalSignature" \
  -keyout /etc/ssl/private/cms.local.key -out /etc/ssl/certs/cms.local.crt
sudo chmod 600 /etc/ssl/private/cms.local.key
sudo cp ~/worker-cms/docker/nginx/cms.conf /etc/nginx/sites-available/cms.conf
sudo ln -s ../sites-available/cms.conf /etc/nginx/sites-enabled/cms.conf
sudo nginx -t && sudo systemctl reload nginx
```

825 days is the longest validity macOS accepts; renew the certificate before
it expires. The nginx site redirects http to https, forwards websockets (the
page editor uses them), allows 30 MB uploads, and sets `CF-Connecting-IP` to
the client's address, which the rate limits and audit log rely on.
`compose.yaml` publishes the CMS on `127.0.0.1:8787` only, so nginx is the
only way in. For another hostname, change `server_name`, the redirect and the
certificate paths in the site file.

## 7. Start the CMS

```bash
cd ~/worker-cms
docker compose pull
docker compose up -d
docker compose logs -f cms
```

Wait for `served as https://cms.local`, then press Ctrl-C; the CMS keeps
running. Each start applies any pending database migrations first. To check
the site through nginx:

```bash
curl -sk --resolve cms.local:443:127.0.0.1 -o /dev/null -w "%{http_code}\n" https://cms.local/auth/login
```

`200` means it works.

## 8. First admin

New accounts start as viewers. Grant `admin` to your own account before you
first sign in, so the grant is recorded in the audit log with the new account.
In `cms.env`, uncomment `INITIAL_USER_ROLES` and set your provider and account
ID (or, for Google and Apple, a verified email):

```bash
INITIAL_USER_ROLES='[{"provider":"github","providerUserId":"1234567","roles":["admin"]}]'
```

For Microsoft the ID is the account's OAuth `sub`, not the Object ID shown in
Entra. See README "7. Set the first user's role" for the format. Then restart
and sign in at `https://cms.local`:

```bash
cd ~/worker-cms
docker compose up -d
```

If the account already exists, promote it in the database instead. A grant
made this way bypasses the audit log, so note who made it and when in your
change record:

```bash
docker compose exec cms node_modules/.bin/wrangler d1 execute DB --local \
  --command "UPDATE users SET role='admin' WHERE id=1 RETURNING id, role"
```

Sign out and back in to pick up the role.

## 9. Trust the certificate

Each computer that opens the CMS warns about the self-signed certificate until
it trusts it. On a Mac:

```bash
scp <user>@cms.local:/etc/ssl/certs/cms.local.crt ~/Downloads/
sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ~/Downloads/cms.local.crt
```

## 10. Scheduled jobs

Two cron jobs, both run as your user: a database snapshot every night at 03:00
(the Pi's local time) and a memory check every 5 minutes. See
[Nightly snapshots](#nightly-snapshots) and [Memory](#memory) for what they do.

```bash
(crontab -l 2>/dev/null | grep -v -e d1-snapshot.sh -e memory-check.sh
 echo '0 3 * * * sh "$HOME/worker-cms/docker/d1-snapshot.sh" >> "$HOME/cms-snapshots.log" 2>&1'
 echo '*/5 * * * * sh "$HOME/worker-cms/docker/memory-check.sh" >> "$HOME/cms-memory.log" 2>&1') | crontab -
crontab -l
```

This keeps any other cron jobs and can be run again safely. Don't run it under
`set -e`: with an empty crontab, `grep` finds nothing and would stop the list
before the two jobs are added.

## 11. Container egress

Stop the CMS containers from opening connections to your LAN and other private
addresses. The CMS already refuses those for its own outbound calls; this adds
the same limit at the host, for anything else running in a container.
[`docker/egress-rules.sh`](../../docker/egress-rules.sh) fills Docker's
`DOCKER-USER` chain:

- it allows replies on connections that are already open, so requests
  arriving through nginx or the tunnel keep working;
- it drops new connections from Docker networks to 10/8, 172.16/12,
  192.168/16, 169.254/16 and 100.64/10.

DNS and outbound internet are not affected. The systemd unit beside the script
re-applies the rules after every Docker start.

```bash
sudo install -m 755 ~/worker-cms/docker/egress-rules.sh /usr/local/sbin/cms-docker-egress.sh
```

```bash
sudo install -m 644 ~/worker-cms/docker/cms-docker-egress.service /etc/systemd/system/
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now cms-docker-egress.service
```

To let containers still reach a particular LAN host, such as a NAS or a
self-hosted plugin, list it in `/etc/default/cms-docker-egress`. Then restart
the unit with `sudo systemctl restart cms-docker-egress`.

```bash
echo 'CMS_EGRESS_ALLOW="192.168.1.20/32"' | sudo tee /etc/default/cms-docker-egress
```

Check that it works. The rules should be listed, the first container command
should print `internet 200`, and the second should print `LAN blocked`. Use
your router's address in place of `192.168.1.1`.

```bash
sudo iptables -S DOCKER-USER
```

```bash
cd ~/worker-cms && docker compose exec -T cms node -e "fetch('https://example.com').then(r=>console.log('internet', r.status)).catch(e=>console.log('internet FAIL', e.cause?.code))"
```

```bash
cd ~/worker-cms && docker compose exec -T cms node -e "fetch('http://192.168.1.1',{signal:AbortSignal.timeout(5000)}).then(r=>console.log('LAN OPEN', r.status)).catch(e=>console.log('LAN blocked', e.name))"
```

The script owns `DOCKER-USER` and rebuilds it on every run, so don't add other
rules to that chain by hand. IPv6 is not covered: if you enable IPv6 in Docker,
add the same rules with `ip6tables` first.

To undo it, empty the chain and disable the unit:

```bash
sudo systemctl disable --now cms-docker-egress.service && sudo iptables -F DOCKER-USER
```

## Plugins on the same host

A plugin can run on the Pi itself, beside the CMS. For example, cms-plugin-events
runs on plain workerd; its README has a "Self-host next to the CMS" section.
Register it as `http://localhost:<port>`, and the CMS calls it directly instead of
going out through Cloudflare and back through the tunnel. The plugin's calls to
the CMS can stay local too.

The CMS still reaches public addresses only. The one exception is the exact
`http://localhost:<port>` origins listed in `LOCAL_PLUGIN_ROUTES`;
`https://localhost:…`, `http://127.0.0.1:…` and other ports stay blocked. Without
the route, registering `http://localhost:<port>` logs
`manifest fetch failed … connecting to localhost:<port> is not allowed`.

Inside the container, `localhost` is the container itself. Compose maps
`host.docker.internal` to Docker's bridge address on the host, `172.17.0.1`, so the
plugin has to listen there: not on `127.0.0.1`, which the container cannot reach,
and not on `0.0.0.0`, which would also expose it to your LAN. In the plugin's
`.env` (cms-plugin-events uses 8790 and 8791 for its cron socket; give each
further plugin its own pair):

```bash
HOST=172.17.0.1
PORT=8790
CRON_PORT=8791
CMS_ORIGIN=https://cms.example.com
CMS_LOCAL_ADDRESS=127.0.0.1:8787
```

`CMS_ORIGIN` and `CMS_LOCAL_ADDRESS` send the plugin's calls to the CMS's public
origin straight to the port the container publishes on the host. Rebuild the
plugin's config after changing `.env` (`npm run selfhost:build`), then restart it.

**Firewall.** Check whether ufw is on:

```bash
sudo ufw status verbose
```

`Status: inactive` needs nothing more. If it is active with
`Default: deny (incoming)`, let the containers reach that port only:

```bash
sudo ufw allow from 172.16.0.0/12 to 172.17.0.1 port 8790 proto tcp comment 'CMS containers to events plugin'
```

If you enable ufw later, allow SSH (`sudo ufw allow OpenSSH`) and every plugin
port first. The [container egress](#11-container-egress) rules don't affect these
connections: they go from a container to the host itself, not through it.

**Route.** Add the route to `~/worker-cms/.env`, then recreate the container:

```bash
LOCAL_PLUGIN_ROUTES=localhost:8790=host.docker.internal:8790
```

```bash
cd ~/worker-cms && docker compose up -d
```

Separate several plugins with commas, for example
`localhost:8790=host.docker.internal:8790,localhost:8792=host.docker.internal:8792`.
Do the same in the staging folder's `.env` if staging should reach the plugin too.
Then register (or edit) the plugin in Admin → Plugins with the URL
`http://localhost:8790`.

If the plugin was connected from Cloudflare before, copy its tenant record into
the self-hosted plugin before you change the URL (the plugin README's "Move the
tenant record" step). Connecting again creates a new signing key, which breaks QR
codes and links already sent.

**Keep it running.** `172.17.0.1` exists only while Docker runs, so start the
plugin after Docker. As `/etc/systemd/system/cms-plugin-events.service`:

```ini
[Unit]
Description=0xCMS events plugin (workerd)
After=docker.service network-online.target
Wants=network-online.target

[Service]
User=cowise
WorkingDirectory=/var/www/worker-cms-plugins/events
EnvironmentFile=/var/www/worker-cms-plugins/events/.env
Environment=CRON_SECONDS=0
ExecStart=/var/www/worker-cms-plugins/events/scripts/workerd.sh
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now cms-plugin-events.service
```

`EnvironmentFile` passes `CRON_PORT` to `scripts/workerd.sh`, which does not read
`.env` itself. Set `CRON_SECONDS=60` if the plugin has cron triggers. To free
memory without a full restart, `sudo systemctl kill -s USR2 cms-plugin-events`
restarts workerd in place.

**Check.** The first command should print the plugin's manifest; the second,
from inside the container, `plugin 200`:

```bash
curl -s http://172.17.0.1:8790/__plugin/manifest | head -c 200; echo
```

```bash
cd ~/worker-cms && docker compose exec -T cms node -e "fetch('http://host.docker.internal:8790/__plugin/manifest',{signal:AbortSignal.timeout(5000)}).then(r=>console.log('plugin', r.status)).catch(e=>console.log('plugin FAIL', e.name, e.cause?.code))"
```

`TimeoutError` means the firewall dropped it; `ECONNREFUSED` means nothing listens
on `172.17.0.1:8790` (check `HOST`, rebuild, restart). After opening Admin →
Plugins, this should print nothing:

```bash
docker logs --since 10m worker-cms-cms-1 2>&1 | grep -E "manifest fetch failed|not allowed"
```

Only the CMS's own traffic is local. Pages the plugin serves to the public (RSVP
or check-in pages, third-party webhooks) still need a public hostname, for example
a tunnel `hostname:` rule pointing at the same port. The plugin's state
(`.wrangler/state/v3` in its folder) is not part of the CMS snapshots; back it up
separately.

## Public address with a Cloudflare Tunnel

`cms.local` exists only on your network. Anything outside it cannot reach the
CMS, notably plugins deployed to Cloudflare: connecting one (Admin → Plugins →
Connect) makes the plugin call back to the CMS to collect its secret, and it
keeps calling the CMS afterwards. With a `.local` address that fails with "The
plugin refused the enrollment". A Cloudflare Tunnel gives the Pi a public
HTTPS address, for example `cms.example.com`, without opening a port on your
router. You need a domain on Cloudflare.

Install `cloudflared` on the Pi from Cloudflare's package repository, so
`apt upgrade` keeps it current:

```bash
sudo mkdir -p --mode=0755 /usr/share/keyrings
curl -fsSL https://pkg.cloudflare.com/cloudflare-public-v2.gpg | sudo tee /usr/share/keyrings/cloudflare-public-v2.gpg >/dev/null
echo 'deb [signed-by=/usr/share/keyrings/cloudflare-public-v2.gpg] https://pkg.cloudflare.com/cloudflared any main' | sudo tee /etc/apt/sources.list.d/cloudflared.list
sudo apt-get update && sudo apt-get install -y cloudflared
```

Create the tunnel on a computer with a browser and `cloudflared` installed
(`brew install cloudflared` on a Mac). `login` opens Cloudflare; choose the
domain the address belongs to:

```bash
cloudflared tunnel login
cloudflared tunnel create cms-pi
cloudflared tunnel route dns cms-pi cms.example.com
```

`create` prints the tunnel ID and writes `~/.cloudflared/<tunnel-id>.json`.
That file lets whoever holds it run the tunnel; keep it secret. Copy it to the
Pi with `scp ~/.cloudflared/<tunnel-id>.json <user>@cms.local:`, then on the
Pi:

```bash
sudo mkdir -p /etc/cloudflared
sudo mv ~/<tunnel-id>.json /etc/cloudflared/ && sudo chmod 600 /etc/cloudflared/<tunnel-id>.json
sudo tee /etc/cloudflared/config.yml >/dev/null <<'EOF'
tunnel: <tunnel-id>
credentials-file: /etc/cloudflared/<tunnel-id>.json

ingress:
  - hostname: cms.example.com
    service: http://127.0.0.1:8787
  - service: http_status:404
EOF
sudo cloudflared service install
systemctl status cloudflared --no-pager
```

The service is enabled at boot and restarts itself if it stops. It forwards to
the CMS directly rather than through nginx; Cloudflare's edge sets
`CF-Connecting-IP` to the visitor's address. Use `127.0.0.1`, not `localhost`:
`localhost` makes cloudflared try `::1` first, where nothing listens.

Then make the public address the CMS's own:

```bash
cd ~/worker-cms
sed -i 's|^BASE_URL=.*|BASE_URL=https://cms.example.com|' .env
docker compose up -d
```

Register `https://cms.example.com/auth/callback` with your OAuth provider, and
work at the new address from then on. `cms.local` still loads pages, because
the server treats every request as one for `BASE_URL`, but signing in returns
you to the new address, and forms submitted from a `cms.local` page are refused
with 403 because their `Origin` no longer matches. To check from any computer:

```bash
curl -s -o /dev/null -w "%{http_code}\n" https://cms.example.com/auth/login
```

## Updating

Each push to `development` that passes CI publishes a new `:development`
image, and each merge into `main` a new `:latest`
(`.github/workflows/docker.yml`). The Pi follows `:development` and updates
only when told to:

```bash
sh ~/worker-cms/docker/update.sh
```

It pulls the checkout and the image, recreates the container only if the image
changed, waits until the CMS answers, removes the replaced image, and prints
the commits it moved between, for example `df941b6 -> 8c7779d`. If the CMS does
not answer within two minutes, it prints the recent log and the tag to go back
to.

To follow `main` instead, set `CMS_TAG=latest` in `.env`; to pin an exact
build, set `CMS_TAG=sha-<commit>`. Then run the update script, or
`docker compose up -d` if the image is already pulled. `docker compose up -d --build` builds the image from
the checkout instead of pulling it.

## Upgrade an existing database for sub-accounts

Use this one-time procedure when `/admin/sub-accounts/setup` asks for a fresh
database. Ordinary image updates apply the new tables but preserve the original
constraints on `users.email` and `users.oauth_id`. The upgrade copies the
complete state volume and rebuilds the private database inside the copy.

These commands assume the standard Linux Compose installation above, Bash,
`flock` and a running CMS image with the profiles feature and migration 0022.
Keep the current image tag and configuration throughout the upgrade. Take
an independent [backup](#backup) first. If the machine hosts several sites,
run each upgrade from that site's checkout.

Before setting any sub-account PINs, configure [`PII_KEYRING`](../field-encryption.md)
in `cms.env`. If a keyring already exists, preserve it and its older versions.
Back it up separately from the database. See [PIN storage and key rotation](../sub-account-plan.md#pin-storage-and-key-rotation).

### Check while the site is online

```bash
cd ~/worker-cms
git pull --ff-only
bash docker/family-upgrade.sh check
```

Confirm the printed site URL, image and source volume. The check applies the
image's private migrations to disposable local storage. Allow space for a full
volume clone plus the fresh private database and working files. The copy tool
also holds the SQL for the private data in memory. A custom Compose override
or bind-mounted state needs a deployment-specific procedure.

### Prepare and activate

Keep traffic and external writers paused until validation is complete. Suspend
automatic restarts, updates, backups and Docker volume pruning for the maintenance
window. Run the following command when ready for downtime.

```bash
bash docker/family-upgrade.sh prepare
```

The script backs up the configuration under `~/cms-family-config.*`, stops the
CMS and mounts the original state read-only for copying. It checks the private
database against the source rows, account mappings, sequences and foreign keys,
then checks SQLite integrity. The published database, uploads and archived
audit objects travel with the volume. Verify sealed archives separately if
enabled. Record both volume names. A failed copy attempts to restart the
original container. Check `docker compose ps` if interrupted.

**Wait for READY.** The CMS stays stopped until you activate or cancel.
To cancel, run `docker compose start cms`. After cancellation or a failed
preparation, move `.family-upgrade` aside before preparing a new copy.
Keep the recorded volume names so you can identify any unused copies.

```bash
bash docker/family-upgrade.sh activate
docker compose logs --tail 30 cms
```

Activation writes `compose.override.yaml` and recreates the CMS on the verified
volume. Keep this file for future updates and retain `.family-upgrade` for
rollback. Sign in, check existing pages, permissions and balances, then open
`/admin/sub-accounts/setup` and confirm that the warning has cleared. Refresh any
host audit rules or backups that reference the original volume path. Once
verified, reopen traffic and resume scheduled maintenance.

### Roll back during maintenance

If activation or the initial checks fail, use the original volume while it
still represents the intended state. Check for writes since activation,
including background jobs and audit events. Reconcile changes you need to keep
before rolling back. Both volumes are retained.

```bash
bash docker/family-upgrade.sh rollback
docker compose logs --tail 30 cms
```

## Backup

All CMS data (databases, uploads, sessions) is in the Docker volume
selected by Compose. Read its current name before stopping the CMS so the
databases are copied in a consistent state:

```bash
cd ~/worker-cms
volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/.wrangler/state"}}{{.Name}}{{end}}{{end}}' "$(docker compose ps -q cms)")
test -n "$volume" || exit 1
docker compose stop
docker run --rm -u "$(id -u):$(id -g)" -v "$volume":/data:ro -v "$PWD":/backup busybox tar czf /backup/cms-state-$(date +%F_%H%M%S).tar.gz -C /data .
docker compose start
```

`-u` makes the archive yours rather than root's. It reads the volume as your
user, which works because the data belongs to uid 1000: the container's `node`
user and the first user Ubuntu creates. Keep `cms.env` with the backup. Losing `JWT_SECRET` signs everyone out but
loses no data.

## Read the databases without stopping the CMS

Each D1 database is a SQLite file in WAL mode inside the data volume, so it
can be read while the CMS writes to it. For a quick query, run Wrangler in the
CMS container:

```bash
cd ~/worker-cms
docker compose exec cms node_modules/.bin/wrangler d1 execute DB --local \
  --command "SELECT id, email, role FROM users"
```

`DB` is the CMS database; `PUBLISHED_DB` holds published content. This runs
any SQL, writes included, so mind what you send.

To open the data in another SQLite tool, `docker/d1-snapshot.mjs` writes a
consistent copy of each database (`VACUUM INTO` on a read-only connection),
from a throwaway container that mounts the same volume:

```bash
cd ~/worker-cms
volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/.wrangler/state"}}{{.Name}}{{end}}{{end}}' "$(docker compose ps -q cms)")
test -n "$volume" || exit 1
mkdir -p ~/cms-snapshot && cd ~/cms-snapshot
docker run --rm -u "$(id -u):$(id -g)" \
  -v "$volume":/data -v "$PWD":/out -v ~/worker-cms/docker:/tools:ro \
  --entrypoint node ghcr.io/lionrockjs/0xcms:development /tools/d1-snapshot.mjs
```

It writes `cms.sqlite` and `cms-published.sqlite`, overwriting earlier copies.
Copy them to another computer with
`scp '<user>@cms.local:cms-snapshot/*.sqlite' .`. Changes to the copies stay
in the copies. Never write to the live files from outside the CMS; make
changes with the Wrangler command above.

### Nightly snapshots

`docker/d1-snapshot.sh` wraps the same snapshot for cron. Each run adds a
folder `~/cms-snapshots/<YYYY-MM-DD_HHMM>/` and deletes snapshot folders older
than 30 days. It uses the running CMS's own image and volume, so it needs no
arguments. [Step 10](#10-scheduled-jobs) runs it every night at 03:00.

Each run appends one line to `~/cms-snapshots.log`. To change the defaults,
pass a folder and a number of days in the crontab line (`crontab -e`), for
example `d1-snapshot.sh /mnt/usb/cms 90`. With `AUDIT_BUCKET_NAME` set, each
snapshot also holds the archived audit segments under `audit/`, the only copy
of events pruned from the database. These snapshots do not include uploaded
media; it is in the volume too and needs the full backup above.

## Memory

The CMS runs on plain workerd: at start Node only writes a standalone workerd
config and exits, and the container idles at about 80 MiB. Media previews are
resized by a small Node thumbnail service (`docker/resize.mjs`, 15–25 MiB) in
place of Miniflare's Images binding. See README "Runtime". (The Miniflare
runtime, which used 300–350 MiB, and its `CMS_RUNTIME` setting are gone; remove
`CMS_RUNTIME` from `.env` if it is still there.)

Two limits guard against growth:

- `docker/memory-check.sh` restarts the CMS's workerd runtime once the
  container uses 720 MiB, but not within 15 minutes of the last start or
  restart. It sends `SIGUSR2`, and `scripts/workerd.sh` swaps in a fresh workerd
  process while the container keeps running: the CMS
  serves again in about 3 seconds, where a container restart takes about 45 on
  a Pi 4 (it reruns the migrations and reloads Wrangler). Requests in flight
  during those seconds fail; stored data is unaffected. The script measures
  memory the way `docker stats` does and prints only when it acts.
- `mem_limit` in `compose.yaml` is a hard cap, 1 GiB by default: past it the
  kernel kills the CMS and Docker starts the container again. It catches
  growth between checks, and growth in the Node process, which a workerd
  restart does not free. Set `CMS_MEMORY_LIMIT` in `.env` to change it, for
  example `1500m`.

[Step 10](#10-scheduled-jobs) runs the check every 5 minutes. To change the
threshold, pass it in MiB in the crontab line (`crontab -e`), for example
`memory-check.sh 900`, and keep it below `CMS_MEMORY_LIMIT`. `~/cms-memory.log` lists each restart with
the memory use before it and 10 seconds after. To restart the runtime by hand:
`docker compose kill -s SIGUSR2 cms`.

## Troubleshooting

- **workerd aborts with "TCMalloc assumes a 48-bit virtual address space"**:
  the kernel uses 39-bit addresses. Check with
  `grep VA_BITS /boot/config-$(uname -r)`; it needs `CONFIG_ARM64_VA_BITS_48=y`.
- **`git pull` or `docker compose pull` fails with a certificate error right
  after boot**: the clock has not been corrected yet. `timedatectl` shows
  `System clock synchronized: no` until it is.
- **`cms.local` redirects to another address**: `BASE_URL` in `.env` does not
  match the address you opened. The CMS redirects every other host to it.
- **502 Bad Gateway for about a minute and a half after boot**: Docker waits
  for the clock, then the CMS takes a while to start. Until it listens, nginx
  and the tunnel get their connections refused or reset. It clears by itself.
- **Connecting a plugin says "The plugin refused the enrollment"**: the plugin
  cannot reach `BASE_URL`. A Cloudflare-hosted plugin needs a public address;
  see [Public address with a Cloudflare Tunnel](#public-address-with-a-cloudflare-tunnel).
