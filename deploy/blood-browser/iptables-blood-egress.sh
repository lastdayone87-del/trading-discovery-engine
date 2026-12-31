#!/usr/bin/env bash
# Draft/production firewall script for Blood Browser on `blood-net` (br-blood).
# Restricts traffic from `blood-net` (172.30.99.0/24) to PUBLIC destinations only:
#   - Uses a dedicated `BLOOD-EGRESS` chain jumped to at position 1 of DOCKER-USER,
#     so rules ALWAYS execute before any pre-existing terminal DOCKER-USER RETURN
#     (Docker <= 27 or upgraded hosts).
#   - Allows ESTABLISHED,RELATED reply packets and same-bridge TCP port 9222
#     (app -> Blood Browser) only; drops all other private/host traffic.
#   - Adds IPv4 and IPv6 INPUT rules blocking new connections from br-blood to
#     the VPS host itself (e.g., 45.94.58.135).
#
# Usage:
#   ./iptables-blood-egress.sh --dry-run   # print rules without applying (no root required)
#   ./iptables-blood-egress.sh --apply     # apply rules idempotently
#   ./iptables-blood-egress.sh --remove    # remove rules cleanly

set -euo pipefail

IFACE="${BLOOD_BRIDGE_IFACE:-br-blood}"
SUBNET_V4="${BLOOD_SUBNET_V4:-172.30.99.0/24}"
BLOOD_PORT="${BLOOD_PORT:-9222}"
VPS_PUBLIC_IP="${VPS_PUBLIC_IP:-45.94.58.135}"
CHAIN_V4="BLOOD-EGRESS"
CHAIN_V6="BLOOD-EGRESS6"
MODE="${1:---dry-run}"

BLOCKED_V4=(
  "10.0.0.0/8"
  "172.16.0.0/12"
  "192.168.0.0/16"
  "127.0.0.0/8"
  "169.254.0.0/16"
  "100.64.0.0/10"
  "224.0.0.0/4"
  "240.0.0.0/4"
  "${VPS_PUBLIC_IP}/32"
)

BLOCKED_V6=(
  "::1/128"
  "fc00::/7"
  "fe80::/10"
  "ff00::/8"
)

run_cmd() {
  if [ "$MODE" = "--dry-run" ]; then
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

apply_v4() {
  # 1. Block new inbound connections from br-blood to the VPS host itself.
  if [ "$MODE" = "--dry-run" ] || ! iptables -C INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; then
    run_cmd iptables -I INPUT 1 -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
  fi

  # 2. Rebuild dedicated BLOOD-EGRESS chain in guaranteed order.
  if [ "$MODE" = "--dry-run" ]; then
    run_cmd iptables -N "$CHAIN_V4"
    run_cmd iptables -F "$CHAIN_V4"
  else
    iptables -N "$CHAIN_V4" 2>/dev/null || true
    iptables -F "$CHAIN_V4"
  fi
  run_cmd iptables -A "$CHAIN_V4" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  # Allow app -> blood-browser:9222 on the same bridge only (never arbitrary ports).
  run_cmd iptables -A "$CHAIN_V4" -i "$IFACE" -o "$IFACE" -s "$SUBNET_V4" -d "$SUBNET_V4" -p tcp --dport "$BLOOD_PORT" -j RETURN
  for cidr in "${BLOCKED_V4[@]}"; do
    run_cmd iptables -A "$CHAIN_V4" -i "$IFACE" ! -o "$IFACE" -s "$SUBNET_V4" -d "$cidr" -j DROP
  done
  # Also block Blood from initiating connections to non-9222 ports on same bridge.
  run_cmd iptables -A "$CHAIN_V4" -i "$IFACE" -o "$IFACE" -s "$SUBNET_V4" -d "$SUBNET_V4" -j DROP
  run_cmd iptables -A "$CHAIN_V4" -j RETURN

  # 3. Clean up any legacy direct DOCKER-USER rules from earlier versions, then
  #    ensure jump sits at position 1 (before any existing terminal RETURN).
  if [ "$MODE" = "--apply" ]; then
    while iptables -C DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN 2>/dev/null; do
      iptables -D DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
    done
    for cidr in "${BLOCKED_V4[@]}"; do
      while iptables -C DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -d "$cidr" -j DROP 2>/dev/null; do
        iptables -D DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -d "$cidr" -j DROP
      done
    done
    while iptables -C DOCKER-USER -i "$IFACE" -j "$CHAIN_V4" 2>/dev/null; do
      iptables -D DOCKER-USER -i "$IFACE" -j "$CHAIN_V4"
    done
  fi
  run_cmd iptables -I DOCKER-USER 1 -i "$IFACE" -j "$CHAIN_V4"

  if [ "$MODE" = "--apply" ]; then
    echo "Applied IPv4 INPUT and DOCKER-USER -> ${CHAIN_V4} rules for ${IFACE} (${SUBNET_V4})."
  fi
}

remove_v4() {
  while iptables -C INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; do
    iptables -D INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
  done
  while iptables -C DOCKER-USER -i "$IFACE" -j "$CHAIN_V4" 2>/dev/null; do
    iptables -D DOCKER-USER -i "$IFACE" -j "$CHAIN_V4"
  done
  # Also remove any legacy direct rules.
  while iptables -C DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN 2>/dev/null; do
    iptables -D DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  done
  for cidr in "${BLOCKED_V4[@]}"; do
    while iptables -C DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -d "$cidr" -j DROP 2>/dev/null; do
      iptables -D DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -d "$cidr" -j DROP
    done
  done
  if iptables -L "$CHAIN_V4" >/dev/null 2>&1; then
    iptables -F "$CHAIN_V4"
    iptables -X "$CHAIN_V4"
  fi
  echo "Removed IPv4 INPUT and ${CHAIN_V4} rules for ${IFACE} (${SUBNET_V4})."
}

apply_v6() {
  if [ "$MODE" = "--dry-run" ]; then
    run_cmd ip6tables -I INPUT 1 -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
    run_cmd ip6tables -N "$CHAIN_V6"
    run_cmd ip6tables -F "$CHAIN_V6"
    run_cmd ip6tables -A "$CHAIN_V6" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
    for cidr in "${BLOCKED_V6[@]}"; do
      run_cmd ip6tables -A "$CHAIN_V6" -i "$IFACE" -d "$cidr" -j DROP
    done
    run_cmd ip6tables -A "$CHAIN_V6" -j RETURN
    run_cmd ip6tables -I DOCKER-USER 1 -i "$IFACE" -j "$CHAIN_V6"
    return 0
  fi
  command -v ip6tables >/dev/null 2>&1 || return 0
  if ! ip6tables -C INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; then
    ip6tables -I INPUT 1 -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
  fi
  ip6tables -L DOCKER-USER >/dev/null 2>&1 || return 0
  ip6tables -N "$CHAIN_V6" 2>/dev/null || true
  ip6tables -F "$CHAIN_V6"
  ip6tables -A "$CHAIN_V6" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  for cidr in "${BLOCKED_V6[@]}"; do
    ip6tables -A "$CHAIN_V6" -i "$IFACE" -d "$cidr" -j DROP
  done
  ip6tables -A "$CHAIN_V6" -j RETURN
  while ip6tables -C DOCKER-USER -i "$IFACE" -j "$CHAIN_V6" 2>/dev/null; do
    ip6tables -D DOCKER-USER -i "$IFACE" -j "$CHAIN_V6"
  done
  ip6tables -I DOCKER-USER 1 -i "$IFACE" -j "$CHAIN_V6"
}

remove_v6() {
  command -v ip6tables >/dev/null 2>&1 || return 0
  while ip6tables -C INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; do
    ip6tables -D INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
  done
  while ip6tables -C DOCKER-USER -i "$IFACE" -j "$CHAIN_V6" 2>/dev/null; do
    ip6tables -D DOCKER-USER -i "$IFACE" -j "$CHAIN_V6"
  done
  for cidr in "${BLOCKED_V6[@]}"; do
    while ip6tables -C DOCKER-USER -i "$IFACE" -d "$cidr" -j DROP 2>/dev/null; do
      ip6tables -D DOCKER-USER -i "$IFACE" -d "$cidr" -j DROP
    done
  done
  if ip6tables -L "$CHAIN_V6" >/dev/null 2>&1; then
    ip6tables -F "$CHAIN_V6"
    ip6tables -X "$CHAIN_V6"
  fi
}

case "$MODE" in
  --dry-run)
    apply_v4
    apply_v6
    ;;
  --apply)
    apply_v4
    apply_v6
    ;;
  --remove)
    remove_v4
    remove_v6
    ;;
  *)
    echo "Usage: $0 [--dry-run|--apply|--remove]" >&2
    exit 2
    ;;
esac
