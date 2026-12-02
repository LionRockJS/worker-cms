# Host database access logging (self-hosted)

On a self-hosted install the CMS's D1 databases are SQLite files in the Docker
volume. SQLite has no server and no logins: whoever can read the file can query
it, and SQLite records nothing. `audit_events` records only what passes through
the CMS. Opening the volume, running `docker compose exec … wrangler d1 execute`,
or copying a nightly snapshot all go around it.

This runbook records those paths on the host with Linux auditd. It is
detection, not prevention: it records who opened the data and what command
they ran. It applies to self-hosted installs only. On Cloudflare D1 there is
no file to open, and the Cloudflare audit log covers account activity.

## What is recorded

| Key | Rule | Records |
|---|---|---|
| `cms-cmd` | [docker/audit/50-cms-host.rules](../../../docker/audit/50-cms-host.rules) | Every command run by a person or their cron jobs, with its full arguments: `docker compose exec`, `wrangler d1 execute --command "…"`, `sqlite3`, `cp`, `scp` (as the server side of a copy) |
| `cms-db` | [docker/audit-rules.sh](../../../docker/audit-rules.sh) | A person's process opening anything in the data volume (D1, KV and R2 state) or in the snapshot folder, to read, write or change attributes |
| `cms-secrets` | [docker/audit-rules.sh](../../../docker/audit-rules.sh) | A person's process opening `cms.env`, which holds `PII_KEYRING`. Without it, encrypted fields in a copied database are unreadable |

Each rule matches only processes with a login uid (`auid`). SSH and cron set
it, and `sudo` keeps the original person's. Daemons and container processes
have none, so the CMS's own constant database traffic is not recorded.

**Known gaps:**

- **`docker exec` runs inside the container without an `auid`.** A query made that way does not appear under `cms-db`. The person's `docker` command line under `cms-cmd` is the record, and the SQL is in it only when passed as an argument.
- **SQL typed into an interactive shell** (`sqlite3`, `wrangler d1 execute` without `--command`) is not in any command line. To record it, turn on sudo session recording (`Defaults log_input,log_output` in a file under `/etc/sudoers.d/`, kept in `/var/log/sudo-io`) and require that direct database work is done under `sudo`.
- **Root can stop auditd or delete its log.** The lock below means removing a rule takes a reboot. Only forwarding the log off the host (step 4) makes deleting it detectable, because the receiver sees the gap.
- **The rules hold only absolute paths.** Rerun `docker/audit-rules.sh` after the volume, the checkout or the snapshot folder moves.

## 1. Limit who can reach the data

The volume lives under `/var/lib/docker/volumes/`, which only root can read.
Anyone in the `docker` group can mount it into a container, so membership is
root-equivalent. The list of people who can read the database directly is:

```bash
getent group sudo docker
```

Record that list, each person's reason, and that SSH accepts keys only, as part
of the access review. Remove anyone who does not need it.

## 2. Install the rules

On the host (the Pi example: `cms.local`), with each CMS container running:

```bash
sudo apt install auditd audispd-plugins
```

```bash
sudo cp ~/worker-cms/docker/audit/*.rules /etc/audit/rules.d/
```

One file per CMS checkout. Pass the folder that checkout's snapshot cron job
writes to (`crontab -l` shows it). The default is `~/cms-snapshots`:

```bash
sh ~/worker-cms/docker/audit-rules.sh | sudo tee /etc/audit/rules.d/60-cms-worker-cms.rules
```

```bash
sh ~/worker-cms-staging/docker/audit-rules.sh ~/cms-snapshots-staging | sudo tee /etc/audit/rules.d/60-cms-worker-cms-staging.rules
```

Load them:

```bash
sudo augenrules --load
```

```bash
sudo auditctl -l
```

`auditctl -l` should list the `cms-cmd`, `cms-db` and `cms-secrets` rules, and
`sudo auditctl -s` should report `enabled 2`. Once the lock is on, changing a
rule means editing the file and rebooting. `augenrules --load` refuses while
the rules are locked.

## 3. Check that it records

From a new SSH session:

```bash
sudo ls /var/lib/docker/volumes/worker-cms_cms-state/_data
```

```bash
sudo ausearch -k cms-db -i --start recent
```

The event should show your login name as `auid`, `ls` as the command and the
volume path. Then run a read-only query through the container and confirm it
shows under `cms-cmd` with your `auid`:

```bash
docker compose -f ~/worker-cms/compose.yaml exec -T cms node_modules/.bin/wrangler d1 execute DB --local --command "SELECT count(*) FROM users"
```

```bash
sudo ausearch -k cms-cmd -i --start recent | grep 'd1 execute'
```

Keep both outputs as the installation evidence.

## 4. Forward the log off the host

Not done yet. This is the same open item as Phase 4b (off-platform shipping) of
the [access-logging design](../plans/access-logging-design-2026-10-29.md).
Until it is done, the record can be deleted by the people it records.

Turn on the syslog plugin, which `audispd-plugins` installs, so audit events
reach rsyslog:

```bash
sudo sed -i 's/^active = no/active = yes/' /etc/audit/plugins.d/syslog.conf
```

Then forward them from rsyslog to an approved receiver that the host's users
cannot write to or delete from. Record the receiver in the supplier register.
Have the receiver alert when the host stops sending, since stopping auditd
shows up only as silence. Restart auditd after changing the plugin:

```bash
sudo systemctl restart auditd
```

## 5. Review

Once a week, and after every approved direct database change, the review owner
lists who touched the data and matches each entry to a change record:

```bash
sudo ausearch -k cms-db --start week-ago --raw | sudo aureport -u --summary -i
```

```bash
sudo ausearch -k cms-secrets -i --start week-ago
```

For any entry that needs a closer look, `sudo ausearch -k cms-db -i --start week-ago`
shows each event with its user, command and path.

Expected entries are the approved operators and the snapshot cron job's
`docker` command. The snapshot itself runs in a container, so it does not appear
under `cms-db`. Any other entry is a finding and should go to the incident
process.

`cms-cmd` also records the cron jobs (`memory-check.sh` every 5 minutes). Size
`max_log_file` and `num_logs` in `/etc/audit/auditd.conf` to keep at least the
review interval locally. The forwarded copy is the one that is retained.
