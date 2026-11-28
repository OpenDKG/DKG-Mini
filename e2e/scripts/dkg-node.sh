#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Starts or stops a throwaway REAL DKG V10 testnet edge node for the real-node variant.
# No chain publish and no funds: working and shared memory only. It does join the testnet network.
#   dkg-node.sh start <dir> <apiPort> <listenPort>    dkg-node.sh stop <dir>
set -euo pipefail
cmd=${1:?start|stop}; dir=${2:?directory}; mkdir -p "$dir/pkg" "$dir/home"; dir=$(cd "$dir" && pwd)
bin="$dir/pkg/node_modules/.bin/dkg"
if [ "$cmd" = stop ]; then
  [ -x "$bin" ] && { DKG_HOME="$dir/home" "$bin" stop || true; }
  exit 0
fi
api=${3:?apiPort}; listen=${4:?listenPort}
if [ ! -x "$bin" ]; then
  printf '{"name":"dkg-e2e-node","private":true,"dependencies":{"@origintrail-official/dkg":"10.1.3"}}' > "$dir/pkg/package.json"
  (cd "$dir/pkg" && npm install --no-audit --no-fund --loglevel=error)
fi
printf '{"name":"dkg-e2e","networkConfig":"testnet","apiPort":%s,"listenPort":%s,"nodeRole":"edge","contextGraphs":[],"autoUpdate":{"enabled":false},"auth":{"enabled":true}}' "$api" "$listen" > "$dir/home/config.json"
DKG_HOME="$dir/home" nohup "$bin" start --foreground > "$dir/node.log" 2>&1 < /dev/null &
for _ in $(seq 1 180); do
  if [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$api/api/status")" = 200 ]; then
    echo "DKG node up. Run with: DKG_NODE_URLS=http://127.0.0.1:$api DKG_NODE_TOKEN_FILE=$dir/home/auth.token pnpm e2e"
    exit 0
  fi
  sleep 1
done
echo "DKG node did not start; last log lines:" >&2; tail -n 30 "$dir/node.log" >&2; exit 1
