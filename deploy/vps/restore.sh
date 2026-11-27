#!/usr/bin/env bash
# Restore an age-encrypted Midman Postgres backup into the RUNNING postgres container.
#
# Usage:
#   restore.sh <backup> <age-identity-file> --yes
#     <backup>            local path (/var/backups/midman/midman-....dump.age) OR an
#                         rclone path (r2:midman-backups/pg/midman-....dump.age)
#     <age-identity-file> the PRIVATE age identity. It is not stored on the VPS; copy
#                         it in for this run only (see deploy/VPS.md, section 6).
#
# Without --yes the script prints the plan and exits 2 without touching anything.
#
# DESTRUCTIVE: pg_restore --clean --if-exists drops and recreates every object in the
# target database. The app services (APP_SERVICES) are stopped first so nothing
# writes during the restore, and started again afterwards.
set -Eeuo pipefail

readonly COMPOSE_FILE="${MIDMAN_COMPOSE_FILE:-/opt/midman/deploy/docker-compose.prod.yml}"
readonly COMPOSE_PROJECT="midman"
readonly DB_SERVICE="postgres"
readonly DB_NAME="midman"
readonly DB_USER="midman"
# Compose service names that write to the database. ASSUMPTION: these match the
# service keys in docker-compose.prod.yml. Override with APP_SERVICES="..." if not.
readonly APP_SERVICES="${APP_SERVICES:-api worker}"

log() {
  printf '[restore %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"
}

usage() {
  cat <<'EOF'
Usage: restore.sh <backup-file-or-rclone-path> <age-identity-file> --yes

Restores a Midman backup into the running postgres container.
Without --yes it only prints what would be overwritten.
EOF
}

compose() {
  docker compose -p "${COMPOSE_PROJECT}" -f "${COMPOSE_FILE}" "$@"
}

db_exec() {
  # Runs psql inside the container (local socket, trust auth in the official image).
  compose exec -T "${DB_SERVICE}" psql -U "${DB_USER}" -d "${DB_NAME}" -v ON_ERROR_STOP=1 "$@"
}

fetch_stream() {
  local src="$1"
  if [[ -f "${src}" ]]; then
    cat -- "${src}"
  else
    rclone cat -- "${src}"
  fi
}

show_plan() {
  local src="$1"
  log "source:   ${src}"
  log "target:   database '${DB_NAME}' in container service '${DB_SERVICE}' (project ${COMPOSE_PROJECT})"
  log "current contents that WILL BE OVERWRITTEN (table, live row estimate):"
  db_exec -Atc "select format('  %s.%s  ~%s rows', schemaname, relname, n_live_tup)
                from pg_stat_user_tables order by schemaname, relname;" || true
  log "application services that will be stopped and restarted: ${APP_SERVICES}"
}

main() {
  if [[ $# -lt 2 ]]; then
    usage
    exit 2
  fi

  local src="$1" identity="$2"
  shift 2

  local confirmed="false" arg
  for arg in "$@"; do
    case "${arg}" in
      --yes) confirmed="true" ;;
      *)
        log "unknown argument: ${arg}"
        usage
        exit 2
        ;;
    esac
  done

  if [[ ! -r "${identity}" ]]; then
    log "cannot read age identity file: ${identity}"
    exit 1
  fi

  local pg_id
  pg_id="$(compose ps -q "${DB_SERVICE}")"
  if [[ -z "${pg_id}" ]]; then
    log "postgres container is not running; start the stack first"
    exit 1
  fi

  show_plan "${src}"

  if [[ "${confirmed}" != "true" ]]; then
    log "dry run only. Re-run with --yes to perform the restore."
    exit 2
  fi

  log "stopping: ${APP_SERVICES}"
  # shellcheck disable=SC2086
  compose stop ${APP_SERVICES}

  log "restoring (decrypt -> pg_restore --clean --if-exists)"
  fetch_stream "${src}" \
    | age -d -i "${identity}" \
    | compose exec -T "${DB_SERVICE}" \
        pg_restore --clean --if-exists --no-owner --no-privileges \
          -U "${DB_USER}" -d "${DB_NAME}"

  log "restore finished; starting: ${APP_SERVICES}"
  # shellcheck disable=SC2086
  compose up -d ${APP_SERVICES}

  log "row estimates after restore:"
  db_exec -Atc "select format('  %s.%s  ~%s rows', schemaname, relname, n_live_tup)
                from pg_stat_user_tables order by schemaname, relname;"
  log "done. Check /api/health/ready and the worker logs before declaring recovery."
}

main "$@"
