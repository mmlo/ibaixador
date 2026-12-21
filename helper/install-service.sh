#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HELPER_PATH="${SCRIPT_DIR}/ibaixador_helper.py"
SERVICE_DIR="${HOME}/.config/systemd/user"
SERVICE_FILE="${SERVICE_DIR}/ibaixador-helper.service"

chmod +x "${HELPER_PATH}"
mkdir -p "${SERVICE_DIR}"

cat > "${SERVICE_FILE}" <<EOF
[Unit]
Description=iBaixador Local yt-dlp & ffmpeg Companion Helper
After=network-online.target

[Service]
Type=simple
Environment="PATH=${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin"
ExecStart=/usr/bin/python3 ${HELPER_PATH}
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now ibaixador-helper.service
systemctl --user is-active ibaixador-helper.service
