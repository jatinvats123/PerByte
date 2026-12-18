#!/bin/sh
# Starts one Fiber node from the official testnet template.
#   FNN_RPC_ADDR  RPC listen address (keep it on 127.0.0.1: the RPC has no authentication)
#   FNN_P2P_ADDR  P2P listen multiaddr
#   FNN_WS_ADDR   optional extra WebSocket listener, e.g. /ip4/0.0.0.0/tcp/8239/ws, for browser
#                 (fiber-js) nodes; a TLS proxy in front of it makes it wss (see Caddyfile)
#   FIBER_SECRET_KEY_PASSWORD  encrypts the node's key store; must match the one it was created with
# The node key lives at /data/ckb/key. If it is missing, a new one is generated: that node then has
# no CKB and no channels until it is funded from the testnet faucet.
set -eu
DATA=/data
: "${FNN_RPC_ADDR:=127.0.0.1:8227}"
: "${FNN_P2P_ADDR:=/ip4/127.0.0.1/tcp/8228}"
: "${FIBER_SECRET_KEY_PASSWORD:?set FIBER_SECRET_KEY_PASSWORD}"
export FIBER_SECRET_KEY_PASSWORD RUST_LOG="${RUST_LOG:-info}"

mkdir -p "$DATA/ckb"
if [ ! -s "$DATA/ckb/key" ]; then
  echo "fnn-entrypoint: no key at $DATA/ckb/key; generating a new (unfunded) node key"
  od -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$DATA/ckb/key"
  echo >> "$DATA/ckb/key"
fi
chmod 600 "$DATA/ckb/key"

sed \
  -e "s#listening_addr: \"/ip4/[^\"]*/tcp/8228\"#listening_addr: \"$FNN_P2P_ADDR\"#" \
  -e "s#announce_listening_addr: true#announce_listening_addr: false#" \
  -e "s#listening_addr: \"127.0.0.1:8227\"#listening_addr: \"$FNN_RPC_ADDR\"#" \
  /opt/fnn-testnet-config.yml > "$DATA/config.yml"
grep -q "\"$FNN_RPC_ADDR\"" "$DATA/config.yml" && grep -q "\"$FNN_P2P_ADDR\"" "$DATA/config.yml" \
  || { echo "fnn-entrypoint: config template changed; could not set listen addresses" >&2; exit 1; }

if [ -n "${FNN_WS_ADDR:-}" ]; then
  # Appended right under the P2P listen address, as fnn's listening_addrs list.
  sed -i "s#^\(  listening_addr: \"$FNN_P2P_ADDR\"\)#\1\n  listening_addrs:\n    - \"$FNN_WS_ADDR\"#" "$DATA/config.yml"
  grep -q "\"$FNN_WS_ADDR\"" "$DATA/config.yml" || { echo "fnn-entrypoint: could not add the WebSocket listener" >&2; exit 1; }
fi

exec fnn -c "$DATA/config.yml" -d "$DATA"
