#!/usr/bin/env bash
# Nightly encrypted Postgres backup for the Midman stack.
#
# Pipeline: pg_dump (custom format, inside the compose postgres container)
#   -> age (public recipient only; the private identity never lives on this box)
#   -> /var/backups/midman/midman-<UTC>.dump.age
#   -> rclone copy to BACKUP_RCLONE_REMOTE (Cloudflare R2)
# Retention: 7 days locally, 30 days remote.
#
# Runs as root from midman-backup.service (needs docker, /var/backups, and the
# rclone config in /root/.config/rclone/rclone.conf). Config: /etc/midman/backup.env.
set -Eeuo pipefail

readonly COMPOSE_FILE="${MIDMAN_COMPOSE_FILE:-/opt/midman/deploy/docker-compose.prod.yml}"
readonly COMPOSE_PROJECT="midman"
readonly DB_SERVICE="postgres"
readonly DB_NAME="midman"
readonly DB_USER="midman"
readonly ENV_FILE="${MIDMAN_BACKUP_ENV:-/etc/midman/backup.env}"
readonly BACKUP_DIR="/var/backups/midman"
readonly LOCAL_KEEP_DAYS=7
readonly REMOTE_KEEP_DAYS=30
readonly DISK_WARN_PCT=80
readonly MIN_DUMP_BYTES=1024
readonly LOCK_FILE="/run/midman-backup.lock"

TS="$(date -u +%Y%m%dT%H%M%SZ)"
FINAL_FILE="${BACKUP_DIR}/midman-${TS}.dump.age"
TMP_FILE="${FINAL_FILE}.partial"

log() {
  printf '[backup %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"
}

# json_escape STRING: escape for embedding inside a JSON string literal.
json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/ }"
  s="${s//$'\r'/ }"
  printf '%s' "$s"
}

# alert MESSAGE: POST a small JSON payload to ALERT_WEBHOOK_URL if set.
# Never fails the caller; the backup's own exit status is what matters.
alert() {
  local msg="$1" payload
  log "ALERT: ${msg}"
  if [[ -z "${ALERT_WEBHOOK_URL:-}" ]]; then
    return 0
  fi
  # "text" for Slack-style webhooks, "content" for Discord; each ignores the other.
  local body
  body="[midman $(json_escape "$(hostname)")] $(json_escape "${msg}")"
  payload="{\"text\":\"${body}\",\"content\":\"${body}\"}"
  if ! curl -fsS -m 10 -X POST \
      -H 'Content-Type: application/json' \
      --data "${payload}" \
      "${ALERT_WEBHOOK_URL}" >/dev/null; then
    log "WARN: alert webhook POST failed"
  fi
}

on_error() {
  local rc="$1" line="$2"
  alert "backup FAILED (exit ${rc}, script line ${line}). See: journalctl -u midman-backup.service"
  exit "${rc}"
}

cleanup() {
  rm -f "${TMP_FILE}"
}

require_cmd() {
  local c
  for c in "$@"; do
    command -v "${c}" >/dev/null 2>&1 || {
      log "missing required command: ${c}"
      return 1
    }
  done
}

load_env() {
  if [[ ! -r "${ENV_FILE}" ]]; then
    log "cannot read ${ENV_FILE}; copy deploy/vps/backup.env.example there (mode 600)"
    return 1
  fi
  set -a
  # shellcheck disable=SC1090
  . "${ENV_FILE}"
  set +a
  if [[ -z "${BACKUP_AGE_RECIPIENT:-}" || "${BACKUP_AGE_RECIPIENT}" != age1* ]]; then
    log "BACKUP_AGE_RECIPIENT must be an age public key (age1...)"
    return 1
  fi
  if [[ -z "${BACKUP_RCLONE_REMOTE:-}" ]]; then
    log "BACKUP_RCLONE_REMOTE is not set"
    return 1
  fi
}

dump_database() {
  # pg_dump runs inside the postgres container over the local socket (trust auth
  # in the official image), so no password is needed. pipefail makes a pg_dump
  # failure fail the whole pipeline even though age exits 0 on empty input.
  docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" \
      exec -T "${DB_SERVICE}" \
      pg_dump -U "${DB_USER}" -Fc "${DB_NAME}" \
    | age -r "${BACKUP_AGE_RECIPIENT}" -o "${TMP_FILE}"
}

verify_size() {
  local bytes
  bytes="$(stat -c %s "${TMP_FILE}")"
  if (( bytes < MIN_DUMP_BYTES )); then
    log "dump is only ${bytes} bytes; refusing to keep it"
    return 1
  fi
  log "dump size: ${bytes} bytes"
}

copy_remote() {
  rclone copy --immutable "${FINAL_FILE}" "${BACKUP_RCLONE_REMOTE}"
}

prune_local() {
  find "${BACKUP_DIR}" -maxdepth 1 -type f -name 'midman-*.dump.age' \
    -mtime +"${LOCAL_KEEP_DAYS}" -print -delete
}

prune_remote() {
  rclone delete --min-age "${REMOTE_KEEP_DAYS}d" \
    --include 'midman-*.dump.age' "${BACKUP_RCLONE_REMOTE}"
}

check_disk() {
  local pct
  pct="$(df --output=pcent / | tail -n 1 | tr -dc '0-9')"
  if (( pct > DISK_WARN_PCT )); then
    alert "disk usage on / is ${pct}% (threshold ${DISK_WARN_PCT}%)"
  else
    log "disk usage on /: ${pct}%"
  fi
}

main() {
  if [[ "${EUID}" -ne 0 ]]; then
    log "must run as root"
    exit 1
  fi

  trap 'on_error $? $LINENO' ERR
  trap cleanup EXIT

  # Prevent overlapping runs (e.g. a manual run during the timer window).
  exec 9>"${LOCK_FILE}"
  if ! flock -n 9; then
    log "another backup is already running"
    exit 1
  fi

  require_cmd docker age rclone stat df find flock
  load_env
  install -d -m 700 "${BACKUP_DIR}"

  log "dumping ${DB_NAME} from service ${DB_SERVICE}"
  dump_database
  verify_size
  mv -f "${TMP_FILE}" "${FINAL_FILE}"

  log "uploading to ${BACKUP_RCLONE_REMOTE}"
  copy_remote

  log "pruning"
  prune_local
  prune_remote

  check_disk
  log "backup complete: ${FINAL_FILE}"
}

main "$@"
