#!/bin/sh
# Waits for what the gateway needs before starting it:
#  - the proxy TLS certificate, which Caddy obtains on first start (can take a minute);
#  - the gateway's Fiber node RPC.
set -eu
if [ -n "${PERBYTE_PROXY_TLS_CERT:-}" ]; then
  i=0
  until [ -s "$PERBYTE_PROXY_TLS_CERT" ] && [ -s "$PERBYTE_PROXY_TLS_KEY" ]; do
    [ $i -eq 0 ] && echo "gateway: waiting for TLS certificate at $PERBYTE_PROXY_TLS_CERT (Caddy is obtaining it)"
    i=$((i + 1))
    [ $i -gt 300 ] && { echo "gateway: no certificate after 10 minutes; check the web container logs and DNS" >&2; exit 1; }
    sleep 2
  done
fi
i=0
until node -e "fetch(process.env.PERBYTE_FIBER_RPC||'http://127.0.0.1:8227',{method:'POST',headers:{'content-type':'application/json'},body:'{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"node_info\",\"params\":[]}'}).then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"; do
  [ $i -eq 0 ] && echo "gateway: waiting for the Fiber node RPC"
  i=$((i + 1))
  [ $i -gt 150 ] && { echo "gateway: Fiber node RPC not reachable after 5 minutes" >&2; exit 1; }
  sleep 2
done
exec "$@"
