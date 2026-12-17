#!/bin/sh
# Starts every PerByte Fiber node (fnn v0.10.1, Linux build) and waits.
# Works on Linux directly, and on Windows inside WSL (the Windows build is blocked
# by Application Control on some machines, so we run the portable Linux binary).
#
# If the host has no compatible glibc (e.g. the musl-based docker-desktop WSL distro),
# the bundled loader in runtime/glibc is used.
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FNN="$ROOT/runtime/fnn/fnn"
DATA="${PERBYTE_NODE_DATA:-$ROOT/.nodes}"
export FIBER_SECRET_KEY_PASSWORD="${FIBER_SECRET_KEY_PASSWORD:-perbyte-testnet-only}"
export RUST_LOG="${RUST_LOG:-info}"
mkdir -p "$ROOT/logs"

run_fnn() {
  if "$FNN" --version >/dev/null 2>&1; then
    "$FNN" "$@"
  else
    "$ROOT/runtime/glibc/ld-linux-x86-64.so.2" --library-path "$ROOT/runtime/glibc" "$FNN" "$@"
  fi
}

for n in ${PERBYTE_NODES:-gateway hub sharer wallet}; do
  if [ "$DATA" != "$ROOT/.nodes" ]; then
    mkdir -p "$DATA/$n/ckb"
    cp "$ROOT/.nodes/$n/ckb/key" "$DATA/$n/ckb/key"
    cp "$ROOT/.nodes/$n/config.yml" "$DATA/$n/config.yml"
  fi
  chmod 600 "$DATA/$n/ckb/key" 2>/dev/null || true
  run_fnn -c "$DATA/$n/config.yml" -d "$DATA/$n" > "$ROOT/logs/$n.log" 2>&1 &
  echo "started $n (pid $!) -> logs/$n.log"
  # Stagger starts: each node resolves contract cell deps from the public CKB RPC
  # at boot, and simultaneous starts get throttled ("Cannot resolve cell dep").
  sleep "${PERBYTE_START_STAGGER:-8}"
done
wait
