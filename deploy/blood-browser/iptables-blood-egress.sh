#!/usr/bin/env bash
# Draft/production firewall script for Blood Browser on `blood-net` (br-blood).
# Restricts traffic from Blood Browser's pinned IP (172.30.99.2) on `blood-net`
# to PUBLIC destinations only without affecting other containers (e.g., the app)
# that also attach to `blood-net`:
#   - Uses dedicated `BLOOD-EGRESS` / `BLOOD-EGRESS6` chains updated atomically
#     via `iptables-restore --noflush` / `ip6tables-restore --noflush` (no
#     fail-open flush window) and keeps the jump at position 1 of DOCKER-USER
#     WITHOUT deleting an active jump before inserting its replacement.
#   - Scopes IPv4 egress and INPUT DROP rules strictly to Blood's pinned IP
#     (${BLOOD_IP_V4}/32), so even if Docker selects `blood-net` as the app's
#     default gateway, the app's own traffic is unaffected.
#   - Allows ESTABLISHED,RELATED reply packets and same-bridge TCP port 9222
#     strictly TO Blood's pinned IP (app -> 172.30.99.2:9222 only); drops all
#     other Blood same-bridge (reverse/peer) and special-use/private/host
#     traffic while permitting Blood outbound traffic to public destinations.
#
# Usage:
#   ./iptables-blood-egress.sh --dry-run   # print rules without applying (no root required)
#   ./iptables-blood-egress.sh --apply     # apply rules atomically and idempotently
#   ./iptables-blood-egress.sh --remove    # remove rules cleanly

set -euo pipefail

IFACE="${BLOOD_BRIDGE_IFACE:-br-blood}"
SUBNET_V4="${BLOOD_SUBNET_V4:-172.30.99.0/24}"
BLOOD_IP_V4="${BLOOD_IP_V4:-172.30.99.2}"
BLOOD_IP_V6="${BLOOD_IP_V6:-}"
BLOOD_PORT="${BLOOD_PORT:-9222}"
VPS_PUBLIC_IP="${VPS_PUBLIC_IP:-45.94.58.135}"
CHAIN_V4="BLOOD-EGRESS"
CHAIN_V6="BLOOD-EGRESS6"
MODE="${1:---dry-run}"

# RFC 1918 / RFC 6890 special-use IPv4 ranges + VPS public IP.
BLOCKED_V4=(
  "0.0.0.0/8"
  "10.0.0.0/8"
  "100.64.0.0/10"
  "127.0.0.0/8"
  "169.254.0.0/16"
  "172.16.0.0/12"
  "192.0.0.0/24"
  "192.0.2.0/24"
  "192.168.0.0/16"
  "198.18.0.0/15"
  "198.51.100.0/24"
  "203.0.113.0/24"
  "224.0.0.0/4"
  "240.0.0.0/4"
  "255.255.255.255/32"
  "${VPS_PUBLIC_IP}/32"
)

BLOCKED_V6=(
  "::/128"
  "::1/128"
  "::ffff:0:0/96"
  "100::/64"
  "2001:db8::/32"
  "fc00::/7"
  "fe80::/10"
  "ff00::/8"
)

# Legacy CIDRs previously written directly into DOCKER-USER (cleaned up on --apply/--remove).
LEGACY_BLOCKED_V4=(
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

# Ensure `-i $IFACE -j $CHAIN` is at position 1 of DOCKER-USER without ever
# deleting the active jump before its replacement is installed.
ensure_docker_user_jump() {
  local tool="$1"
  local chain="$2"
  local first_rule
  first_rule="$("$tool" -S DOCKER-USER 2>/dev/null | sed -n '2p' || true)"
  if [ "$first_rule" != "-A DOCKER-USER -i ${IFACE} -j ${chain}" ]; then
    "$tool" -I DOCKER-USER 1 -i "$IFACE" -j "$chain"
  fi
  # Remove any stale/duplicate jumps beyond position 1 in reverse line order.
  local dup_lines
  dup_lines="$("$tool" -S DOCKER-USER 2>/dev/null | awk -v iface="$IFACE" -v ch="$chain" '
    NR > 2 && $0 == "-A DOCKER-USER -i " iface " -j " ch { print NR - 1 }
  ' | sort -rn || true)"
  for num in $dup_lines; do
    "$tool" -D DOCKER-USER "$num"
  done
}

build_v4_restore() {
  cat <<EOF
*filter
:${CHAIN_V4} - [0:0]
-A ${CHAIN_V4} -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
-A ${CHAIN_V4} -i ${IFACE} -o ${IFACE} -s ${SUBNET_V4} -d ${BLOOD_IP_V4}/32 -p tcp --dport ${BLOOD_PORT} -j RETURN
EOF
  for cidr in "${BLOCKED_V4[@]}"; do
    printf -- '-A %s -i %s ! -o %s -s %s/32 -d %s -j DROP\n' "$CHAIN_V4" "$IFACE" "$IFACE" "$BLOOD_IP_V4" "$cidr"
  done
  cat <<EOF
-A ${CHAIN_V4} -i ${IFACE} -o ${IFACE} -s ${BLOOD_IP_V4}/32 -d ${SUBNET_V4} -j DROP
-A ${CHAIN_V4} -j RETURN
COMMIT
EOF
}

build_v6_restore() {
  local src_match=""
  if [ -n "$BLOOD_IP_V6" ]; then
    src_match=" -s ${BLOOD_IP_V6}"
  fi
  cat <<EOF
*filter
:${CHAIN_V6} - [0:0]
-A ${CHAIN_V6} -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
EOF
  if [ -n "$BLOOD_IP_V6" ]; then
    printf -- '-A %s -i %s -o %s -d %s -p tcp --dport %s -j RETURN\n' "$CHAIN_V6" "$IFACE" "$IFACE" "$BLOOD_IP_V6" "$BLOOD_PORT"
  fi
  for cidr in "${BLOCKED_V6[@]}"; do
    printf -- '-A %s -i %s ! -o %s%s -d %s -j DROP\n' "$CHAIN_V6" "$IFACE" "$IFACE" "$src_match" "$cidr"
  done
  # Restrict same-bridge IPv6 traffic: drop Blood (or all when BLOOD_IP_V6 unset) except BLOOD_IP_V6:BLOOD_PORT above.
  cat <<EOF
-A ${CHAIN_V6} -i ${IFACE} -o ${IFACE}${src_match} -j DROP
-A ${CHAIN_V6} -j RETURN
COMMIT
EOF
}

apply_v4() {
  if [ "$MODE" = "--dry-run" ]; then
    printf '[dry-run] iptables -I INPUT 1 -i %s -s %s/32 -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP\n' "$IFACE" "$BLOOD_IP_V4"
    printf '[dry-run] iptables-restore --noflush <<'\''EOF'\''\n'
    build_v4_restore
    printf 'EOF\n'
    printf '[dry-run] ensure DOCKER-USER[1] is -i %s -j %s (insert before removing duplicates)\n' "$IFACE" "$CHAIN_V4"
    return 0
  fi

  # 1. Block new inbound connections from Blood's pinned IP only to the VPS host.
  if ! iptables -C INPUT -i "$IFACE" -s "${BLOOD_IP_V4}/32" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; then
    iptables -I INPUT 1 -i "$IFACE" -s "${BLOOD_IP_V4}/32" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
  fi
  # Clean up any legacy unscoped bridge-wide INPUT drop rule AFTER inserting the pinned rule.
  while iptables -C INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; do
    iptables -D INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
  done

  # 2. Atomically create/replace BLOOD-EGRESS (no fail-open flush window).
  build_v4_restore | iptables-restore --noflush

  # 3. Ensure jump sits at position 1 without deleting an active jump first,
  #    then clean up any legacy direct DOCKER-USER rules from earlier versions.
  ensure_docker_user_jump iptables "$CHAIN_V4"
  while iptables -C DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN 2>/dev/null; do
    iptables -D DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  done
  for cidr in "${LEGACY_BLOCKED_V4[@]}"; do
    while iptables -C DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -d "$cidr" -j DROP 2>/dev/null; do
      iptables -D DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -d "$cidr" -j DROP
    done
  done

  echo "Applied IPv4 INPUT and DOCKER-USER -> ${CHAIN_V4} rules atomically for Blood=${BLOOD_IP_V4}/32 on ${IFACE}."
}

remove_v4() {
  while iptables -C INPUT -i "$IFACE" -s "${BLOOD_IP_V4}/32" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; do
    iptables -D INPUT -i "$IFACE" -s "${BLOOD_IP_V4}/32" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
  done
  while iptables -C INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; do
    iptables -D INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
  done
  while iptables -C DOCKER-USER -i "$IFACE" -j "$CHAIN_V4" 2>/dev/null; do
    iptables -D DOCKER-USER -i "$IFACE" -j "$CHAIN_V4"
  done
  while iptables -C DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN 2>/dev/null; do
    iptables -D DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  done
  for cidr in "${LEGACY_BLOCKED_V4[@]}"; do
    while iptables -C DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -d "$cidr" -j DROP 2>/dev/null; do
      iptables -D DOCKER-USER -i "$IFACE" -s "$SUBNET_V4" -d "$cidr" -j DROP
    done
  done
  if iptables -L "$CHAIN_V4" >/dev/null 2>&1; then
    iptables -F "$CHAIN_V4"
    iptables -X "$CHAIN_V4"
  fi
  echo "Removed IPv4 INPUT and ${CHAIN_V4} rules for ${IFACE} (${BLOOD_IP_V4}/32)."
}

apply_v6() {
  if [ "$MODE" = "--dry-run" ]; then
    if [ -n "$BLOOD_IP_V6" ]; then
      printf '[dry-run] ip6tables -I INPUT 1 -i %s -s %s -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP\n' "$IFACE" "$BLOOD_IP_V6"
    else
      printf '[dry-run] ip6tables -I INPUT 1 -i %s -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP\n' "$IFACE"
    fi
    printf '[dry-run] ip6tables-restore --noflush <<'\''EOF'\''\n'
    build_v6_restore
    printf 'EOF\n'
    printf '[dry-run] ensure DOCKER-USER[1] is -i %s -j %s (insert before removing duplicates)\n' "$IFACE" "$CHAIN_V6"
    return 0
  fi

  command -v ip6tables >/dev/null 2>&1 || return 0
  command -v ip6tables-restore >/dev/null 2>&1 || return 0
  if [ -n "$BLOOD_IP_V6" ]; then
    if ! ip6tables -C INPUT -i "$IFACE" -s "$BLOOD_IP_V6" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; then
      ip6tables -I INPUT 1 -i "$IFACE" -s "$BLOOD_IP_V6" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
    fi
    while ip6tables -C INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; do
      ip6tables -D INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
    done
  else
    if ! ip6tables -C INPUT -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; then
      ip6tables -I INPUT 1 -i "$IFACE" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
    fi
  fi
  ip6tables -L DOCKER-USER >/dev/null 2>&1 || return 0
  # Atomically create/replace BLOOD-EGRESS6 (no fail-open flush window).
  build_v6_restore | ip6tables-restore --noflush
  # Keep active jump at position 1 without deleting before inserting.
  ensure_docker_user_jump ip6tables "$CHAIN_V6"
  echo "Applied IPv6 INPUT and DOCKER-USER -> ${CHAIN_V6} rules atomically for ${IFACE}."
}

remove_v6() {
  command -v ip6tables >/dev/null 2>&1 || return 0
  if [ -n "$BLOOD_IP_V6" ]; then
    while ip6tables -C INPUT -i "$IFACE" -s "$BLOOD_IP_V6" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP 2>/dev/null; do
      ip6tables -D INPUT -i "$IFACE" -s "$BLOOD_IP_V6" -m conntrack ! --ctstate ESTABLISHED,RELATED -j DROP
    done
  fi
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

# L2 bridge guard (br_netfilter is not loaded on Ubuntu 24.04).
# Requires `nftables` CLI and kernel `nf_conntrack_bridge` (present on 6.8+).
build_l2_nft() {
  cat <<EOF
table bridge blood_l2
flush table bridge blood_l2
table bridge blood_l2 {
  chain forward {
    type filter hook forward priority -200; policy accept;
    meta ibrname != "${IFACE}" accept
    ether type arp accept
    ip saddr ${BLOOD_IP_V4} ip daddr ${SUBNET_V4} tcp sport ${BLOOD_PORT} ct state established,related accept
    ip saddr ${SUBNET_V4} ip daddr ${BLOOD_IP_V4} tcp dport ${BLOOD_PORT} accept
    ip saddr ${BLOOD_IP_V4} counter drop
    ip daddr ${BLOOD_IP_V4} counter drop
EOF
  if [ -n "$BLOOD_IP_V6" ]; then
    cat <<EOF
    meta l4proto ipv6-icmp icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert, nd-router-advert } accept
    ip6 saddr ${BLOOD_IP_V6} tcp sport ${BLOOD_PORT} ct state established,related accept
    ip6 daddr ${BLOOD_IP_V6} tcp dport ${BLOOD_PORT} accept
    ip6 saddr ${BLOOD_IP_V6} counter drop
    ip6 daddr ${BLOOD_IP_V6} counter drop
    ether type ip6 counter drop
EOF
  else
    printf '    ether type ip6 counter drop\n'
  fi
  cat <<EOF
  }
}
EOF
}

apply_l2_nft() {
  if [ "$MODE" = "--dry-run" ]; then
    printf '[dry-run] nft -f - <<'\''EOF'\''\n'
    build_l2_nft
    printf 'EOF\n'
    return 0
  fi
  if ! command -v nft >/dev/null 2>&1; then
    echo "ERROR: nft CLI not found; install nftables (e.g. apt-get install -y nftables) before applying Blood firewall." >&2
    return 1
  fi
  build_l2_nft | nft -f -
  echo "Applied nftables bridge blood_l2 L2 isolation for Blood=${BLOOD_IP_V4} on ${IFACE}."
}

remove_l2_nft() {
  command -v nft >/dev/null 2>&1 || return 0
  if nft list table bridge blood_l2 >/dev/null 2>&1; then
    nft delete table bridge blood_l2
    echo "Removed nftables bridge blood_l2 table."
  fi
}

case "$MODE" in
  --dry-run)
    apply_v4
    apply_v6
    apply_l2_nft
    ;;
  --apply)
    apply_v4
    apply_v6
    apply_l2_nft
    ;;
  --remove)
    remove_v4
    remove_v6
    remove_l2_nft
    ;;
  *)
    echo "Usage: $0 [--dry-run|--apply|--remove]" >&2
    exit 2
    ;;
esac
