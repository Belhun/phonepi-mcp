#!/usr/bin/env bash
# Verify an SSH SOCKS5 tunnel exits from the same public IP as the remote bridge host.
# Usage: check-socks-ip.sh [socks-port]
# Env: PHONEPI_SSH_TARGET (required), PHONEPI_SSH_KEY, PHONEPI_SSH_PROXY,
#      PHONEPI_SSH_HOST_ALIAS, START=1 to open a temporary tunnel.
set -euo pipefail

TARGET="${PHONEPI_SSH_TARGET:?set PHONEPI_SSH_TARGET to user@host}"
PORT="${1:-${PAIR_SOCKS_PORT:-10805}}"
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=20)
if [[ -n "${PHONEPI_SSH_KEY:-}" ]]; then
  SSH+=(-i "${PHONEPI_SSH_KEY/#\~/$HOME}")
fi
if [[ -n "${PHONEPI_SSH_HOST_ALIAS:-}" ]]; then
  SSH+=(-o "HostKeyAlias=${PHONEPI_SSH_HOST_ALIAS}")
fi
if [[ -n "${PHONEPI_SSH_PROXY:-}" ]]; then
  SSH+=(-o "ProxyCommand=${PHONEPI_SSH_PROXY}")
fi

TP=""
cleanup() {
  if [[ -n "${TP}" ]]; then
    kill "$TP" 2>/dev/null || true
    wait "$TP" 2>/dev/null || true
  fi
}
trap cleanup EXIT HUP INT TERM

if [[ "${START:-0}" == 1 ]]; then
  "${SSH[@]}" -N -D "127.0.0.1:${PORT}" -o ExitOnForwardFailure=yes "$TARGET" &
  TP=$!
fi
for _ in $(seq 1 40); do
  ss -ltn | grep -q "127.0.0.1:${PORT} " && break
  sleep 0.5
done
ss -ltnp | grep "127.0.0.1:${PORT} " || echo "port $PORT not listening"
A=$(curl -s --max-time 20 --socks5-hostname "127.0.0.1:${PORT}" https://api.ipify.org || true)
B=$("${SSH[@]}" "$TARGET" 'curl -s --max-time 20 https://api.ipify.org' || true)
D=$(curl -s --max-time 20 https://api.ipify.org || true)
echo "via-socks=${A} remote-direct=${B} local-direct=${D}"
[[ -n "$A" && "$A" == "$B" ]] && echo MATCH || echo NOMATCH
[[ "$A" != "$D" ]] && echo DIFFERS_FROM_LOCAL || echo SAME_AS_LOCAL
