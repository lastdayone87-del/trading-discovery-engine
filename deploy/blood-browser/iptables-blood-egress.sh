#!/usr/bin/env bash
# Draft only — review carefully before running on the VPS.
# Restricts outbound traffic from `blood-net` (br-blood / 172.30.99.0/24) to
# PUBLIC destinations only via Docker's DOCKER-USER chain.
#
# Blocks new outbound connections from Blood Browser to:
#   - RFC1918 private networks (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16)
#   - Loopback, link-local, CGNAT, multicast, reserved ranges
#   - The VPS public IP itself (override with VPS_PUBLIC_IP env var)
#   - IPv6 loopback / ULA / link-local (when ip6tables is available)
#
# Usage:
#   ./iptables-blood-egress.sh --dry-run   # print rules without applying
#   ./iptables-blood-egress.sh --apply     # apply rules idempotently
#   ./iptables-blood-egress.sh --remove    # remove rules cleanly

set -euo pipefail

IFACE="${BLOOD_BRIDGE_IFACE:-br-blood}"
SUBNET_V4="${BLOOD_SUBNET_V4:-172.30.99.0/24}"
VPS_PUBLIC_IP="${VPS_PUBLIC_IP:-45.94.58.135}"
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
  # Block new inbound connections from br-blood to the VPS host itself (e.g. 45.94.58.135).
  if [ "$MODE" = "--dry-run" ] || ! iptables -C INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; then
    run_cmd iptables -I INPUT 1 -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
  fi
  # Allow reply packets (e.g., HTTP responses back to the app container).
  if [ "$MODE" = "--dry-run" ] || ! iptables -C DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN 2>/dev/null; then
    run_cmd iptables -I DOCKER-USER 1 -i "$IFACE" -s "$SUBNET_V4" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  fi
  for cidr in "${BLOCKED_V4[@]}"; do
    if [ "$MODE" = "--dry-run" ] || ! iptables -C DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -d "$cidr" -j DROP 2>/dev/null; then
      run_cmd iptables -A DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -d "$cidr" -j DROP
    fi
  done
  # Ensure explicit rule ordering: keep RETURN before DROPs, and DROP before final DOCKER-USER RETURN.
  if [ "$MODE" = "--apply" ]; then
    echo "Applied IPv4 INPUT and DOCKER-USER egress rules for ${IFACE} (${SUBNET_V4})."
  fi
}

remove_v4() {
  while iptables -C INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; do
    iptables -D INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
  done
  while iptables -C DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN 2>/dev/null; do
    iptables -D DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  done
  for cidr in "${BLOCKED_V4[@]}"; do
    while iptables -C DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -d "$cidr" -j DROP 2>/dev/null; do
      iptables -D DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -d "$cidr" -j DROP
    done
  done
  echo "Removed IPv4 INPUT and DOCKER-USER egress rules for ${IFACE} (${SUBNET_V4})."
}

apply_v6() {
  command -v ip6tables >/dev/null 2>&1 || return 0
  if [ "$MODE" = "--dry-run" ] || ! ip6tables -C INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; then
    run_cmd ip6tables -I INPUT 1 -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
  fi
  ip6tables -L DOCKER-USER >/dev/null 2>&1 || return 0
  for cidr in "${BLOCKED_V6[@]}"; do
    if [ "$MODE" = "--dry-run" ] || ! ip6tables -C DOCKER-USER -i "$IFACE" -d "$cidr" -j DROP 2>/dev/null; then
      run_cmd ip6tables -I DOCKER-USER 1 -i "$IFACE" -d "$cidr" -j DROP
    fi
  done
}

remove_v6() {
  command -v ip6tables >/dev/null 2>&1 || return 0
  while ip6tables -C INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; do
    ip6tables -D INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
  done
  ip6tables -L DOCKER-USER >/dev/null 2>&1 || return 0
  for cidr in "${BLOCKED_V6[@]}"; do
    while ip6tables -C DOCKER-USER -i "$IFACE" -d "$cidr" -j DROP 2>/dev/null; do
      ip6tables -D DOCKER-USER -i "$IFACE" -d "$cidr" -j DROP
    done
  done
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
