#!/usr/bin/env bash
# Install the Google Messages bridge + stream-drop watchdog on a Linux host.
# Usage:
#   sudo PHONEPI_SERVICE_USER="$USER" ./install-watchdog.sh
# Env:
#   PHONEPI_SERVICE_USER     Unix user that owns the bridge (required)
#   PHONEPI_BRIDGE_BIN       installed binary path (default /usr/local/bin/phonepi-gmessages)
#   PHONEPI_WATCHDOG_OWNER   optional texting-owner value; omit to always watch
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
USER_NAME="${PHONEPI_SERVICE_USER:?set PHONEPI_SERVICE_USER to the Unix user that runs the bridge}"
BIN="${PHONEPI_BRIDGE_BIN:-/usr/local/bin/phonepi-gmessages}"
HOME_DIR="$(getent passwd "$USER_NAME" | cut -d: -f6)"
LIB=/usr/local/lib/phonepi

install -d -m 0755 "$LIB"
install -m 0755 "$HERE/../watchdog/watchdog.sh" "$LIB/watchdog.sh"

sed \
  -e "s|PHONEPI_USER|${USER_NAME}|g" \
  -e "s|PHONEPI_HOME|${HOME_DIR}|g" \
  -e "s|^ExecStart=.*|ExecStart=${BIN} serve|" \
  "$HERE/phonepi-gmessages.service" > /etc/systemd/system/phonepi-gmessages.service

install -m 0644 "$HERE/phonepi-gmessages-watchdog.service" /etc/systemd/system/phonepi-gmessages-watchdog.service
install -m 0644 "$HERE/phonepi-gmessages-watchdog.timer" /etc/systemd/system/phonepi-gmessages-watchdog.timer

if [[ -n "${PHONEPI_WATCHDOG_OWNER:-}" ]]; then
  mkdir -p /etc/systemd/system/phonepi-gmessages-watchdog.service.d
  cat > /etc/systemd/system/phonepi-gmessages-watchdog.service.d/owner.conf <<EOF
[Service]
Environment=PHONEPI_WATCHDOG_OWNER=${PHONEPI_WATCHDOG_OWNER}
Environment=PHONEPI_TEXTING_OWNER_FILE=${HOME_DIR}/.phonepi/texting-owner
EOF
else
  rm -f /etc/systemd/system/phonepi-gmessages-watchdog.service.d/owner.conf
fi

systemctl daemon-reload
systemctl enable --now phonepi-gmessages.service
systemctl enable --now phonepi-gmessages-watchdog.timer
echo "Installed phonepi-gmessages and watchdog timer for user ${USER_NAME}."
