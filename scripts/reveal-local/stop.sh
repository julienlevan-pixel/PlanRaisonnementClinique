#!/usr/bin/env bash
set -eu
root=$(git rev-parse --show-toplevel)
dir=$(cat "$root/.local-reveal-fixture-path")
[[ "$dir" =~ ^/tmp/prc-reveal\.[A-Za-z0-9]+$ ]] || exit 1
id=prc-reveal-${dir##*.}
if test -f "$dir/env"; then
  source "$dir/env"
  if test -r "/proc/$PRC_FIXTURE_GATEWAY_PID/cmdline" && tr '\0' '\n' <"/proc/$PRC_FIXTURE_GATEWAY_PID/cmdline" | grep -Fxq "$dir/port"; then kill "$PRC_FIXTURE_GATEWAY_PID"; fi
fi
for name in "$id-rt" "$id-db"; do
  if docker --host=unix:///var/run/docker.sock container inspect "$name" >/dev/null 2>&1; then docker --host=unix:///var/run/docker.sock rm -fv "$name"; fi
done
docker --host=unix:///var/run/docker.sock network rm "$id"
rm -f "$dir/env" "$dir/signing.pem" "$root/.local-reveal-fixture-path"
