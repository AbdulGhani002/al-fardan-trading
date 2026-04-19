#!/usr/bin/env bash
# One-shot bootstrap for a fresh Ubuntu/Debian VPS.
#
# Provisions:
#   1. Node 20 LTS + rustup (MSRV 1.74+) + build toolchain
#   2. Unprivileged service user `alfardan`
#   3. Clone of github.com/AbdulGhani002/al-fardan-trading into
#      /opt/al-fardan-trading
#   4. Rust + TS build
#   5. systemd unit + .env template
#
# Run as root. Idempotent — safe to re-run after updates.
#
#   curl -fsSL https://raw.githubusercontent.com/AbdulGhani002/al-fardan-trading/master/deploy/bootstrap.sh | sudo bash
#
# Or, once the repo is cloned:
#   sudo bash /opt/al-fardan-trading/deploy/bootstrap.sh
set -euo pipefail

REPO_URL="https://github.com/AbdulGhani002/al-fardan-trading.git"
DEST=/opt/al-fardan-trading
SERVICE_USER=alfardan
SERVICE_NAME=trading

echo "==> Installing system packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl git build-essential pkg-config libssl-dev ca-certificates

echo "==> Installing Node 20 LTS"
if ! command -v node >/dev/null || ! node -v | grep -q '^v20'; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
  apt-get install -y nodejs
fi

echo "==> Ensuring service user ${SERVICE_USER}"
if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  useradd --system --create-home --shell /bin/bash "${SERVICE_USER}"
fi

echo "==> Installing Rust for ${SERVICE_USER}"
sudo -u "${SERVICE_USER}" bash -c '
  if ! command -v cargo >/dev/null 2>&1; then
    curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --default-toolchain stable --profile minimal
  fi
'

echo "==> Cloning / updating ${DEST}"
if [ ! -d "${DEST}" ]; then
  git clone "${REPO_URL}" "${DEST}"
else
  git -C "${DEST}" fetch --all --prune
  git -C "${DEST}" reset --hard origin/master
fi
chown -R "${SERVICE_USER}:${SERVICE_USER}" "${DEST}"

echo "==> Installing npm deps + building"
sudo -u "${SERVICE_USER}" bash -lc "cd ${DEST} && source \$HOME/.cargo/env && npm ci && npm run build"

echo "==> .env template"
if [ ! -f "${DEST}/.env" ]; then
  cp "${DEST}/.env.example" "${DEST}/.env"
  echo "    wrote ${DEST}/.env — EDIT IT before starting the service:"
  echo "      - JWT_SECRET must match the CRM"
  echo "      - CORS_ORIGINS should list the CRM's Vercel URL"
  echo "      - MONGODB_URI for the hourly persistence worker"
  chown "${SERVICE_USER}:${SERVICE_USER}" "${DEST}/.env"
  chmod 600 "${DEST}/.env"
fi

echo "==> Installing systemd unit"
cp "${DEST}/deploy/trading.service" "/etc/systemd/system/${SERVICE_NAME}.service"
systemctl daemon-reload
systemctl enable "${SERVICE_NAME}"

echo
echo "================================================================"
echo " Bootstrap complete."
echo
echo " Next steps:"
echo "   1. Edit ${DEST}/.env (JWT_SECRET, CORS_ORIGINS, MONGODB_URI)"
echo "   2. sudo systemctl start ${SERVICE_NAME}"
echo "   3. sudo journalctl -u ${SERVICE_NAME} -f    # watch logs"
echo "   4. curl http://localhost:4010/health       # liveness"
echo "================================================================"
