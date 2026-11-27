# Midman single-VPS runbook

Operator runbook for one GreenCloud Singapore VPS (2 vCPU / 4 GB / 35 GB, Ubuntu 24.04)
behind Cloudflare. This covers the host, the stack, backups, and recovery.

For the contract deployment and its verification steps, see
[`deploy/DEPLOYMENT.md`](DEPLOYMENT.md). That file is the deploy contract. This runbook
links to it and does not repeat it.

Scripts and units live in [`deploy/vps/`](vps/). Stack files referenced here
(`deploy/docker-compose.prod.yml`, `deploy/Caddyfile`, `deploy/.env.production.example`,
`deploy/docker/*.Dockerfile`, `.github/workflows/images.yml`) are maintained alongside
this runbook.

---

## Overview

```text
 Browser
   |
   v
 Cloudflare (proxied DNS, SSL Full strict, WAF)
   |
   v  origin :80/:443 (ufw allows only these)
 VPS (Docker compose project "midman")
   caddy ---+--> web        (Next.js, public pages)
            +--> api        (Fastify, /api/*)
                  |--> postgres
                  |--> clamav   (evidence scanning)
   worker ---------> postgres
          \-------> External EVM RPCs (BSC, Base, Polygon, Arbitrum, Optimism)
```

- `caddy` is the only container that publishes ports (80/443). Everything else is on
  the internal compose network.
- `worker` polls external JSON-RPC providers sequentially (with stagger and housekeeping
  throttling) and writes to Postgres — no local blockchain nodes run on the VPS.
- `clamav` is used by the api for evidence uploads.
- Evidence blobs live in Cloudflare R2, not on disk.

---

## Prerequisites

Have these ready before touching the server.

1. **Domain on Cloudflare.** The zone is active, and you can edit DNS and SSL settings.
2. **Hosted JSON-RPC providers** for each enabled low-gas EVM network (BSC primary, plus any of Base, Polygon, Arbitrum, Optimism — two independent URLs per chain for failover).
3. **Cloudflare R2 bucket** `midman-backups` and an R2 API token with object read/write/list
   and delete on that bucket.
4. **GHCR access.** A GitHub personal access token with `read:packages` for the account
   `ejie0404`. Images are `ghcr.io/ejie0404/midman-{api,worker,web}`.
5. **Alert webhook URL** (Slack-compatible incoming webhook, or any endpoint that accepts
   `{"text": "..."}`).
6. **age keypair, generated OFFLINE.** On your workstation, not on the VPS:

   ```text
   age-keygen -o midman-backup-identity.txt
   # The "Public key:" line (age1...) goes into BACKUP_AGE_RECIPIENT on the VPS.
   # midman-backup-identity.txt (the PRIVATE identity) goes into a password manager or
   # offline vault. It never goes on the VPS. Without it, backups cannot be restored.
   ```

7. **Secrets from `deploy/.env.production.example`**, which you generate with
   `openssl rand -hex 32`. Keep a copy offline (see section 7).

---

## 1. Provision

1. SSH in as root with the key you gave GreenCloud:

   ```text
   ssh root@<vps-ip>
   ```

2. Upload the setup script. The repo is cloned later, as `deploy`:

   ```text
   # from your workstation
   scp deploy/vps/setup.sh root@<vps-ip>:/root/setup.sh
   ```

3. Put your public key in `/root/.ssh/authorized_keys` if it is not there (GreenCloud usually
   does this for you). `setup.sh` copies it to `deploy`.

4. Run the setup script as root:

   ```text
   bash /root/setup.sh
   ```

   It is idempotent, so re-run it after any failure. It does the following:
   apt upgrade; installs ufw, fail2ban, unattended-upgrades, age, rclone and Docker Engine
   with the compose plugin; creates user `deploy` in `docker` and `sudo`; sets up ufw
   (22, 80, 443/tcp, 443/udp); configures fail2ban for sshd; sets Docker log rotation and
   `live-restore`; creates a 4 GB swapfile with `vm.swappiness=10`; sets UTC; and
   disables SSH password and root login. The SSH step runs last and aborts if `deploy`
   has no key.

5. **Before you close the root session**, open a second terminal and confirm:

   ```text
   ssh deploy@<vps-ip>
   docker ps
   sudo -v        # needs a password for deploy: run `sudo passwd deploy` as root first
   ```

   Only close the root session once this works. Root SSH is now disabled.

---

## 2. Cloudflare

In the zone for your domain:

1. **DNS:** an `A` record for the app hostname (e.g. `midman.example.com`) pointing to the
   VPS IP, with the orange cloud (**Proxied**) on.
2. **SSL/TLS > Overview:** set the mode to **Full (strict)**. Caddy must hold a publicly
   trusted certificate for this to work. See the note in section 3.
3. **SSL/TLS > Edge Certificates:** turn on **Always Use HTTPS**.
4. **Security > WAF > Rate limiting rules (optional but recommended):** add a rule on
   `http.request.uri.path starts_with "/api/auth/"` that limits each IP (for example,
   20 requests per 1 minute) and blocks or challenges on exceed.

---

## 3. First deploy

As `deploy`. `/opt/midman` already exists (created by `setup.sh`):

```text
git clone <repo-url> /opt/midman                     # empty dir, first time only
cd /opt/midman
git checkout <release-branch-or-tag>
cp deploy/.env.production.example deploy/.env
chmod 600 deploy/.env
```

Edit `deploy/.env`:

- Set `MIDMAN_TAG` to the `sha-xxxxxxx` tag that CI pushed for the release commit.
- Set the domain and the two Base RPC URLs.
- Set the R2 credentials.
- Generate every 32-byte secret with `openssl rand -hex 32`. This includes `EVIDENCE_KEK_HEX`
  and `RECEIPT_SIGNER_KEY`, which you must back up offline (section 7).
- Leave `HUB_ADDRESS` and `INDEXER_FROM_BLOCK` empty until the contract is deployed (section 4).

Log in to GHCR, then start the stack. Use `--password-stdin` so the token stays out of shell history:

```text
printf '%s' "$GHCR_PAT" | docker login ghcr.io -u ejie0404 --password-stdin
docker compose -p midman -f deploy/docker-compose.prod.yml up -d
docker compose -p midman -f deploy/docker-compose.prod.yml ps
```

Wait until every service is `healthy` or `running`. The first start runs database
migrations, and ClamAV takes a few minutes to load its signatures. Then check readiness:

```text
curl -fsS https://<domain>/api/health/ready
```

A failure here usually means a missing or wrong value in `deploy/.env`. Check logs with
`docker compose -p midman -f deploy/docker-compose.prod.yml logs --tail=100 <service>`.

**Certificate note:** Caddy issues its certificate over ACME. Through the Cloudflare proxy,
the HTTP-01 challenge is forwarded to the origin on port 80, which is open. If
`deploy/Caddyfile` instead uses a Cloudflare Origin CA certificate, leave the Cloudflare
SSL mode at Full (strict) and install that certificate where Caddy expects it.

---

## 4. Contract deploy (pointer)

Follow [`deploy/DEPLOYMENT.md`](DEPLOYMENT.md) exactly. **Base Sepolia comes first.**
Do not deploy to Base mainnet until that document's checklist is green.

After the hub is deployed on the target network:

1. In `deploy/.env` on the VPS, set `HUB_ADDRESS` and `INDEXER_FROM_BLOCK` (the deploy block).
2. In the GitHub repository settings, set the `NEXT_PUBLIC_*` **variables** (not secrets)
   used by the web build, so they match the new hub and chain.
3. Rebuild the web image in CI (push to `main` or re-run `images.yml`), then on the VPS:

   ```text
   # set MIDMAN_TAG in deploy/.env to the new sha-xxxxxxx tag, then:
   docker compose -p midman -f deploy/docker-compose.prod.yml pull
   docker compose -p midman -f deploy/docker-compose.prod.yml up -d
   ```

   The web image bakes `NEXT_PUBLIC_*` in at build time, so an env change alone does not update it.

---

## 5. Updates and rollback

**Update:** CI builds and pushes `ghcr.io/ejie0404/midman-*:sha-xxxxxxx` on each merge.
On the VPS:

```text
cd /opt/midman && git pull --ff-only
# set MIDMAN_TAG=sha-<new> in deploy/.env
docker compose -p midman -f deploy/docker-compose.prod.yml pull
docker compose -p midman -f deploy/docker-compose.prod.yml up -d
curl -fsS https://<domain>/api/health/ready
```

**Rollback to the previous build:** set `MIDMAN_TAG` back to the previous `sha-...` value
and run `up -d` again. This is fast and does not touch data.

**Migrations are forward-only.** If a release applied a migration that must be undone,
rolling the image back is not enough. Restore the database from a backup taken before the
release (section 6), then roll back the image. Take a manual backup before any release with
a migration:

```text
sudo /bin/bash /opt/midman/deploy/vps/backup.sh
```

---

## 6. Backups

Backups are `pg_dump -Fc`, encrypted with age to the public recipient, and uploaded to R2.
Local copies are kept 7 days and remote copies 30 days. The timer runs daily at 18:30 UTC.
The backup script alerts when `/` is above 80%.

**Install the config and rclone remote (as root):**

```text
sudo install -m 600 -o root -g root /opt/midman/deploy/vps/backup.env.example /etc/midman/backup.env
sudo nano /etc/midman/backup.env        # set BACKUP_AGE_RECIPIENT, BACKUP_RCLONE_REMOTE, ALERT_WEBHOOK_URL
sudo rclone config                      # create remote "r2": type s3, provider Cloudflare,
                                        # R2 access key + secret, endpoint https://<account-id>.r2.cloudflarestorage.com
sudo rclone lsf r2:midman-backups/      # confirm the bucket is reachable
```

**Enable the timer:**

```text
sudo cp /opt/midman/deploy/vps/midman-backup.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now midman-backup.timer
sudo systemctl start midman-backup.service      # run once now
sudo journalctl -u midman-backup.service -n 50 --no-pager
systemctl list-timers midman-backup.timer
ls -lh /var/backups/midman/
```

Confirm the first backup appears in R2, then move on. If the run fails, the webhook fires
and the journal has the reason.

**Monthly restore drill (required).** A backup you have not restored is not a backup.
Do this at least once a month and record the result. The drill restores into a
throwaway container, so the live database is not touched.

The age identity is private and not kept on the VPS. For the drill, copy it into RAM
for the session only, then delete it:

```text
# on your workstation: copy the identity to the VPS RAM disk, not disk
scp midman-backup-identity.txt deploy@<vps-ip>:/dev/shm/identity.txt   # run from the workstation
# on the VPS:
chmod 600 /dev/shm/identity.txt

# scratch database, same major version as the compose postgres image
docker run -d --rm --name midman-drill -e POSTGRES_PASSWORD=drill \
  -e POSTGRES_USER=midman -e POSTGRES_DB=midman postgres:16
sleep 8

LATEST=$(sudo rclone lsf r2:midman-backups/pg/ | sort | tail -n1)
sudo rclone cat "r2:midman-backups/pg/${LATEST}" \
  | age -d -i /dev/shm/identity.txt \
  | docker exec -i midman-drill pg_restore --no-owner --no-privileges -U midman -d midman

docker exec midman-drill psql -U midman -d midman -c '\dt'
docker exec midman-drill psql -U midman -d midman -Atc 'select count(*) from information_schema.tables where table_schema = '\''public'\'';'

# clean up: stop the container, delete the identity from RAM
docker stop midman-drill
shred -u /dev/shm/identity.txt
```

Note the drill result (date, backup file, table count, and any errors) in the ops log.

**Real restore (the live database is damaged):** use `restore.sh`. It refuses to run
without `--yes`, prints what will be overwritten, stops the app services, restores, and
restarts them. Copy the identity to RAM first, the same as the drill:

```text
# run with sudo: rclone's config lives in /root, where backups are configured
cd /opt/midman
sudo bash deploy/vps/restore.sh r2:midman-backups/pg/midman-<UTC>.dump.age /dev/shm/identity.txt        # dry run
sudo bash deploy/vps/restore.sh r2:midman-backups/pg/midman-<UTC>.dump.age /dev/shm/identity.txt --yes  # restores
shred -u /dev/shm/identity.txt
```

A local file path works too, for example `/var/backups/midman/midman-<UTC>.dump.age`.

---

## 7. Keys on the box

Only hot keys live on this VPS. The keys are:

- sponsor key
- keeper key
- receipt signer key (`RECEIPT_SIGNER_KEY`)
- admission signer key

**Never** put on this box: governance, panel, veto, or treasury keys. Those stay with
their holders, on hardware or in a multisig.

Back up these two offline (encrypted, in the vault, and not only on the VPS). They are the
only way to decrypt evidence and verify receipts:

- `EVIDENCE_KEK_HEX`: losing it makes stored evidence unreadable.
- `RECEIPT_SIGNER_KEY`: losing it breaks receipt verification for past receipts.

Keep `deploy/.env` at mode 600. It holds the hot keys.

---

## 8. Emergency page

Serve a static maintenance page from Cloudflare Pages so users see a clear message if the
origin is down or the stack is being repaired.

1. Create a Cloudflare Pages project (direct upload is fine) containing
   `apps/web/public/emergency.html` as `index.html`.
2. During an incident, switch the app hostname to that page. The usual way is to change the
   proxied record, or to use a Cloudflare Worker route, so that traffic reaches the Pages
   project instead of the VPS.
3. Restore the DNS record or route after the incident, and record the change in the ops log.

---

## 9. GreenCloud CPU & Capacity Budget (2 vCPU / 4 GB / 35 GB)

GreenCloud enforces a **30% sustained average CPU limit** (`0.60` vCPU average on 2 cores) and a **10-minute/day 100% burst threshold**. This stack stays comfortably inside those limits across all 5 low-gas EVM chains (**BSC, Base, Polygon, Arbitrum, Optimism**) when run as follows:

- **External RPCs only (zero local blockchain nodes):** The `worker` and `api` containers query external HTTPS JSON-RPC providers (`MIDMAN_CHAINS_JSON`), so multi-chain indexing uses minimal I/O-bound CPU (~3–8% total host CPU at normal volume) inside a single stack — no extra containers needed per EVM chain. Keep staging/testnet on a separate VPS/env.
- **Per-container CPU caps (`deploy/docker-compose.prod.yml`):** Every service carries an explicit `cpus:` quota (`caddy: 0.25`, `web: 0.50`, `api: 0.50`, `worker: 0.35`, `postgres: 0.50`, `clamav: 0.35`) and ClamAV sets `FRESHCLAM_CHECKS=1` + `CLAMD_CONF_MaxThreads=2` so background virus-DB reloads cannot trip the 10-minute burst limit.
- **Staggered multi-chain worker:** `WORKER_INTERVAL_MS=30000`, `WORKER_CHAIN_STAGGER_MS=1000`, and `WORKER_HOUSEKEEPING_EVERY=4` space out chain polls sequentially with 1s sleeps between chains and run reconciliation/monitoring every 4th cycle (~2 min), avoiding synchronized CPU spikes.
- **Never build on the VPS:** Never run `docker build`, `pnpm build`, `next build`, or `forge build` on the VPS (builds saturate 100% CPU for minutes and can exhaust your daily burst budget). Always pull pre-built CI images with `docker compose pull`.
- **Memory & Disk (4 GB / 35 GB):** ClamAV uses ~1.3 GB (`mem_limit: 1536m`), Postgres `640m`, web/api/worker/caddy share the rest (~1.3 GB), with a 4 GB swapfile as safety net. Watch usage with `docker stats` and `free -h`, and prune old images (`docker image prune`) after each release.
