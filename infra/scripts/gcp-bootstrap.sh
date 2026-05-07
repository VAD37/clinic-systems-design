#!/usr/bin/env bash
# Bootstraps a fresh Debian 12 host for the clinic-backend prod stack.
# Idempotent — installs system packages and host-local prerequisites only.
# SSH keys, GitHub deploy key, repo clone, and systemd install are NOT in scope —
# the operator handles those after this script finishes.
#
# Usage on a bare host:
#   scp infra/scripts/gcp-bootstrap.sh clinic-0:/tmp/
#   ssh clinic-0 'bash /tmp/gcp-bootstrap.sh'
#
# What this does:
#   - apt: docker-ce + compose plugin, git, make, sops, age, postgresql-client, jq, rsync, tar
#   - 2 GiB swapfile (persisted in /etc/fstab) if none configured
#   - $USER added to docker group if missing
#   - Generates ~/.config/sops/age/keys.txt if missing; prints public key
#
# After this script finishes, operator does (in this order):
#   1. Copy GitHub deploy key into ~/.ssh/, configure ~/.ssh/config 'github-clinic' alias.
#   2. Add the printed age recipient to .sops.yaml on the dev box; re-encrypt; push.
#   3. git clone github-clinic:VAD37/clinic-backend.git ~/clinic-backend
#   4. Install systemd auto-deploy timer:
#        sudo cp ~/clinic-backend/infra/systemd/clinic-deploy.* /etc/systemd/system/
#        ln -sfn ~/clinic-backend/infra/scripts/auto-deploy.sh ~/.local/bin/clinic-auto-deploy.sh
#        sudo systemctl daemon-reload && sudo systemctl enable --now clinic-deploy.timer

set -euo pipefail

AGE_KEY="$HOME/.config/sops/age/keys.txt"
SWAPFILE="/swapfile"
SWAP_SIZE_MB=2048
SOPS_VERSION="v3.9.4"

log()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\n\033[1;33m!!  %s\033[0m\n' "$*"; }
ok()   { printf '    \033[1;32m✓\033[0m %s\n' "$*"; }

require_debian_12() {
  if [ ! -r /etc/os-release ]; then
    echo "cannot read /etc/os-release — refusing to run"; exit 1
  fi
  . /etc/os-release
  if [ "${ID:-}" != "debian" ] || [ "${VERSION_ID:-}" != "12" ]; then
    warn "this script targets Debian 12 (got ID=$ID VERSION_ID=$VERSION_ID) — proceeding anyway"
  fi
}

install_apt_packages() {
  log "Installing base packages"
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
    ca-certificates curl gnupg lsb-release \
    git make jq tar rsync \
    age \
    postgresql-client
  ok "base packages installed"
}

install_sops() {
  if command -v sops >/dev/null 2>&1; then
    ok "sops already installed ($(sops --version | head -1))"
    return
  fi
  log "Installing sops $SOPS_VERSION (binary release)"
  local arch
  case "$(uname -m)" in
    x86_64)  arch=amd64 ;;
    aarch64) arch=arm64 ;;
    *) echo "unsupported arch $(uname -m) for sops binary"; exit 1 ;;
  esac
  local url="https://github.com/getsops/sops/releases/download/${SOPS_VERSION}/sops-${SOPS_VERSION}.linux.${arch}"
  local tmp; tmp=$(mktemp)
  curl -fsSL "$url" -o "$tmp"
  sudo install -m 0755 "$tmp" /usr/local/bin/sops
  rm -f "$tmp"
  ok "sops installed: $(sops --version | head -1)"
}

install_docker() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    ok "docker + compose plugin already present ($(docker --version))"
    return
  fi
  log "Installing Docker CE from official repo"
  sudo install -m 0755 -d /etc/apt/keyrings
  if [ ! -f /etc/apt/keyrings/docker.asc ]; then
    sudo curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
    sudo chmod a+r /etc/apt/keyrings/docker.asc
  fi
  local codename
  codename="$(. /etc/os-release && echo "$VERSION_CODENAME")"
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] \
https://download.docker.com/linux/debian $codename stable" |
    sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
    docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  sudo systemctl enable --now docker
  ok "docker installed: $(docker --version)"
}

ensure_docker_group() {
  if id -nG "$USER" | tr ' ' '\n' | grep -qx docker; then
    ok "$USER already in docker group"
  else
    log "Adding $USER to docker group"
    sudo usermod -aG docker "$USER"
    warn "log out and back in (or run 'newgrp docker') for group to take effect"
  fi
}

ensure_swap() {
  if /usr/sbin/swapon --show=NAME --noheadings | grep -q .; then
    ok "swap already configured ($(/usr/sbin/swapon --show=SIZE --noheadings | head -1 | tr -d ' '))"
    return
  fi
  log "Creating ${SWAP_SIZE_MB} MiB swapfile at $SWAPFILE"
  sudo fallocate -l "${SWAP_SIZE_MB}M" "$SWAPFILE" 2>/dev/null || \
    sudo dd if=/dev/zero of="$SWAPFILE" bs=1M count="$SWAP_SIZE_MB" status=none
  sudo chmod 600 "$SWAPFILE"
  sudo mkswap "$SWAPFILE" >/dev/null
  sudo swapon "$SWAPFILE"
  if ! grep -q "^$SWAPFILE" /etc/fstab; then
    echo "$SWAPFILE none swap sw 0 0" | sudo tee -a /etc/fstab > /dev/null
  fi
  ok "swap on, persisted in /etc/fstab"
}

ensure_age_key() {
  if [ -s "$AGE_KEY" ]; then
    ok "age key exists at $AGE_KEY"
    return
  fi
  log "Generating age keypair"
  mkdir -p "$(dirname "$AGE_KEY")"
  chmod 700 "$(dirname "$AGE_KEY")"
  age-keygen -o "$AGE_KEY" 2>&1 | grep -v '^Public key:' || true
  chmod 600 "$AGE_KEY"
  ok "age key written ($AGE_KEY)"
}

print_summary() {
  echo
  echo "════════════════════════════════════════════════════════════════"
  echo "  Bootstrap summary"
  echo "════════════════════════════════════════════════════════════════"
  echo
  echo "Host:        $(hostname)  ($(uname -m), $(. /etc/os-release; echo "$PRETTY_NAME"))"
  echo "User:        $USER"
  echo "Docker:      $(docker --version 2>/dev/null || echo 'missing')"
  echo "Compose:     $(docker compose version 2>/dev/null | head -1 || echo 'missing')"
  echo "sops/age:    $(sops --version 2>/dev/null | head -1) / $(age --version 2>/dev/null)"
  echo "Swap:        $(/usr/sbin/swapon --show=SIZE --noheadings | head -1 | tr -d ' ' || echo 'none')"
  echo
  echo "── Age recipient for this host ─────────────────────────────────"
  echo
  echo "Add to .sops.yaml on the dev box, then \`make secrets-encrypt && git push\`:"
  echo
  age-keygen -y "$AGE_KEY"
  echo
  echo "── Next steps (operator) ───────────────────────────────────────"
  echo "  1. Copy GitHub deploy key into ~/.ssh/, set up 'github-clinic' alias."
  echo "  2. Register age recipient above in .sops.yaml; re-encrypt; push."
  echo "  3. git clone github-clinic:VAD37/clinic-backend.git ~/clinic-backend"
  echo "  4. Install + enable the auto-deploy timer:"
  echo "       sudo cp ~/clinic-backend/infra/systemd/clinic-deploy.* /etc/systemd/system/"
  echo "       mkdir -p ~/.local/bin && ln -sfn ~/clinic-backend/infra/scripts/auto-deploy.sh \\"
  echo "         ~/.local/bin/clinic-auto-deploy.sh"
  echo "       sudo systemctl daemon-reload && sudo systemctl enable --now clinic-deploy.timer"
  echo
}

main() {
  require_debian_12
  install_apt_packages
  install_sops
  install_docker
  ensure_docker_group
  ensure_swap
  ensure_age_key
  print_summary
}

main "$@"
