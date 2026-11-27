#!/usr/bin/env bash
# Provision a fresh Ubuntu 24.04 VPS (GreenCloud Singapore, 2 vCPU / 4 GB) for the
# Midman stack. Idempotent: safe to re-run after a partial failure.
#
# Usage, as root on the box:
#   bash /opt/midman/deploy/vps/setup.sh     (or upload it first, see deploy/VPS.md)
#
# Order matters: the SSH hardening step runs LAST and aborts unless the deploy
# user already has an authorized public key, so the operator cannot be locked out.
#
# FIREWALL CAVEAT: Docker writes its own iptables rules. Ports published with a
# compose `ports:` mapping BYPASS ufw. The only mitigation is in
# deploy/docker-compose.prod.yml: publish nothing except Caddy's 80/443. postgres,
# clamav, api, web and worker must stay on the internal compose network with no
# `ports:` entries. ufw still governs host-level services (sshd, fail2ban, etc.).
set -euo pipefail

readonly DEPLOY_USER="deploy"
readonly APP_DIR="/opt/midman"
readonly BACKUP_DIR="/var/backups/midman"
readonly CONFIG_DIR="/etc/midman"
readonly SSHD_DROPIN="/etc/ssh/sshd_config.d/99-midman.conf"
readonly SWAPFILE="/swapfile"
readonly SWAP_SIZE="4G"
readonly DOCKER_GPG_FPR="9DC858229FC7DD38854AE2D88D81803C0EBFCD88"

export DEBIAN_FRONTEND=noninteractive

# Set by write_file: "true" when the destination content changed.
CHANGED="false"

log() {
  printf '[setup %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"
}

die() {
  printf '[setup ERROR] %s\n' "$*" >&2
  exit 1
}

require_root() {
  if [[ "${EUID}" -ne 0 ]]; then
    die "must run as root (try: sudo bash $0)"
  fi
}

# write_file DEST MODE < content
# Writes stdin to DEST atomically, only if the content differs. Sets CHANGED.
write_file() {
  local dest="$1" mode="$2" tmp
  tmp="$(mktemp)"
  cat >"${tmp}"
  if [[ -f "${dest}" ]] && cmp -s "${tmp}" "${dest}"; then
    CHANGED="false"
  else
    install -D -m "${mode}" "${tmp}" "${dest}"
    CHANGED="true"
    log "wrote ${dest}"
  fi
  rm -f "${tmp}"
}

apt_base() {
  log "apt update + upgrade"
  apt-get update -y
  apt-get -y \
    -o Dpkg::Options::=--force-confdef \
    -o Dpkg::Options::=--force-confold \
    upgrade
  log "installing base packages"
  apt-get install -y --no-install-recommends \
    ca-certificates curl gnupg ufw fail2ban unattended-upgrades \
    age rclone git
}

ensure_deploy_user() {
  if ! id -u "${DEPLOY_USER}" >/dev/null 2>&1; then
    log "creating user ${DEPLOY_USER}"
    useradd --create-home --shell /bin/bash "${DEPLOY_USER}"
  fi
  # sudo group: the deploy user has no password, so sudo needs one set with
  # `passwd deploy` (or use root). SSH password login is disabled below.
  usermod -aG sudo "${DEPLOY_USER}"

  local ssh_dir="/home/${DEPLOY_USER}/.ssh"
  local ak="${ssh_dir}/authorized_keys"
  install -d -m 700 -o "${DEPLOY_USER}" -g "${DEPLOY_USER}" "${ssh_dir}"
  if [[ ! -s "${ak}" && -s /root/.ssh/authorized_keys ]]; then
    log "copying root's authorized_keys to ${DEPLOY_USER}"
    install -m 600 -o "${DEPLOY_USER}" -g "${DEPLOY_USER}" \
      /root/.ssh/authorized_keys "${ak}"
  fi
}

configure_ufw() {
  log "configuring ufw"
  # Allow SSH BEFORE enabling, or the session that runs this script is cut off.
  ufw default deny incoming
  ufw default allow outgoing
  ufw allow 22/tcp comment 'ssh'
  ufw allow 80/tcp comment 'http (caddy)'
  ufw allow 443/tcp comment 'https (caddy)'
  ufw allow 443/udp comment 'http3 (caddy)'
  ufw --force enable
}

configure_fail2ban() {
  log "configuring fail2ban sshd jail"
  write_file /etc/fail2ban/jail.d/midman-sshd.local 0644 <<'EOF'
[sshd]
enabled = true
backend = systemd
maxretry = 5
findtime = 10m
bantime = 1h
EOF
  systemctl enable fail2ban >/dev/null
  if [[ "${CHANGED}" == "true" ]]; then
    systemctl restart fail2ban
  else
    systemctl start fail2ban
  fi
}

configure_unattended_upgrades() {
  log "enabling unattended-upgrades"
  write_file /etc/apt/apt.conf.d/20auto-upgrades 0644 <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
EOF
  systemctl enable --now unattended-upgrades >/dev/null
}

install_docker() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    log "docker and compose plugin already installed"
  else
    log "installing Docker Engine from Docker's apt repository"
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc

    # Refuse to continue if the downloaded key is not Docker's published key.
    local fpr
    fpr="$(gpg --show-keys --with-colons /etc/apt/keyrings/docker.asc)"
    if ! grep -q "${DOCKER_GPG_FPR}" <<<"${fpr}"; then
      rm -f /etc/apt/keyrings/docker.asc
      die "Docker apt key fingerprint mismatch; expected ${DOCKER_GPG_FPR}"
    fi

    local codename arch
    codename="$(. /etc/os-release && printf '%s' "${VERSION_CODENAME}")"
    arch="$(dpkg --print-architecture)"
    write_file /etc/apt/sources.list.d/docker.sources 0644 <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: ${codename}
Components: stable
Architectures: ${arch}
Signed-By: /etc/apt/keyrings/docker.asc
EOF
    apt-get update -y
    apt-get install -y \
      docker-ce docker-ce-cli containerd.io \
      docker-buildx-plugin docker-compose-plugin
  fi
  systemctl enable --now docker >/dev/null
  # Membership in the docker group is root-equivalent. Only the deploy user gets it.
  usermod -aG docker "${DEPLOY_USER}"
}

configure_docker_daemon() {
  log "configuring Docker daemon (log rotation, live-restore)"
  write_file /etc/docker/daemon.json 0644 <<'EOF'
{
  "log-driver": "json-file",
  "log-opts": {
    "max-size": "10m",
    "max-file": "5"
  },
  "live-restore": true
}
EOF
  if [[ "${CHANGED}" == "true" ]]; then
    systemctl restart docker
  fi
}

configure_swap() {
  if [[ ! -e "${SWAPFILE}" ]]; then
    if [[ -n "$(swapon --show --noheadings)" ]]; then
      log "swap already active; not creating ${SWAPFILE}"
    else
      log "creating ${SWAP_SIZE} swapfile at ${SWAPFILE}"
      fallocate -l "${SWAP_SIZE}" "${SWAPFILE}"
      chmod 600 "${SWAPFILE}"
      mkswap "${SWAPFILE}" >/dev/null
    fi
  fi

  if [[ -e "${SWAPFILE}" ]]; then
    local active
    active="$(swapon --show=NAME --noheadings)"
    if [[ "${active}" != *"${SWAPFILE}"* ]]; then
      swapon "${SWAPFILE}"
    fi
    if ! grep -qE "^${SWAPFILE}[[:space:]]" /etc/fstab; then
      printf '%s none swap sw 0 0\n' "${SWAPFILE}" >>/etc/fstab
      log "added ${SWAPFILE} to /etc/fstab"
    fi
  fi

  write_file /etc/sysctl.d/99-midman.conf 0644 <<'EOF'
vm.swappiness = 10
EOF
  sysctl -q --system
}

configure_timezone() {
  if [[ "$(timedatectl show -p Timezone --value)" != "UTC" ]]; then
    log "setting timezone to UTC"
    timedatectl set-timezone UTC
  fi
}

prepare_dirs() {
  log "preparing ${APP_DIR}, ${CONFIG_DIR}, ${BACKUP_DIR}"
  install -d -m 755 -o "${DEPLOY_USER}" -g "${DEPLOY_USER}" "${APP_DIR}"
  install -d -m 750 -o root -g root "${CONFIG_DIR}"
  install -d -m 700 -o root -g root "${BACKUP_DIR}"
}

# Last step on purpose. Disables password and root SSH login only when the deploy
# user has a public key, and only if the effective sshd config agrees.
harden_sshd() {
  local ak="/home/${DEPLOY_USER}/.ssh/authorized_keys"
  if [[ ! -s "${ak}" ]] || ! grep -qE '^(ssh-|ecdsa-|sk-)' "${ak}"; then
    die "refusing to disable SSH password/root login: ${ak} has no public key.
Add your key to it (from your workstation: ssh-copy-id deploy@<host>, or paste
the key into ${ak}), confirm 'ssh deploy@<host>' works in a NEW session, then re-run this script."
  fi

  # sshd uses the FIRST value it reads, and cloud images often ship a drop-in
  # (50-cloud-init.conf) with PasswordAuthentication yes. Comment out conflicting
  # directives in the other drop-ins (backup kept) so the midman file wins.
  local f
  for f in /etc/ssh/sshd_config.d/*.conf; do
    [[ -e "${f}" ]] || continue
    [[ "${f}" == "${SSHD_DROPIN}" ]] && continue
    if grep -qiE '^[[:space:]]*(PasswordAuthentication|PermitRootLogin|KbdInteractiveAuthentication)[[:space:]]' "${f}"; then
      log "disabling conflicting sshd directives in ${f} (backup: ${f}.midman.bak)"
      cp -n "${f}" "${f}.midman.bak"
      sed -i -E 's/^[[:space:]]*(PasswordAuthentication|PermitRootLogin|KbdInteractiveAuthentication)([[:space:]])/# disabled by midman setup: &/I' "${f}"
    fi
  done

  write_file "${SSHD_DROPIN}" 0644 <<'EOF'
# Managed by deploy/vps/setup.sh (midman). Do not edit by hand.
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
EOF

  # Validate syntax, then check the EFFECTIVE config before touching the daemon.
  if ! sshd -t; then
    rm -f "${SSHD_DROPIN}"
    die "sshd -t failed; removed ${SSHD_DROPIN}, sshd left unchanged"
  fi
  local effective kv
  effective="$(sshd -T)"
  for kv in "passwordauthentication no" "permitrootlogin no" "kbdinteractiveauthentication no"; do
    if ! grep -qx "${kv}" <<<"${effective}"; then
      rm -f "${SSHD_DROPIN}"
      die "effective sshd config lacks '${kv}'; removed ${SSHD_DROPIN}. Inspect /etc/ssh/sshd_config.d/ and re-run."
    fi
  done

  log "reloading sshd"
  systemctl reload ssh
  log "SSH hardened. Keep this root session open until 'ssh ${DEPLOY_USER}@<host>' works."
}

main() {
  require_root
  apt_base
  ensure_deploy_user
  configure_ufw
  configure_fail2ban
  configure_unattended_upgrades
  install_docker
  configure_docker_daemon
  configure_swap
  configure_timezone
  prepare_dirs
  harden_sshd
  log "setup complete"
}

main "$@"
