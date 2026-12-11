#!/bin/sh
# B2 A/B on a quiet machine: 3 repetitions, alternating order, raw-driver control before, between and after.
cd "$(dirname "$0")/../.."
R="node bench/playground/run.mjs --size 8 --budget 500 --steps 1000,2000,3000 --step-sec 20 --queue-ms 200"
raw() { echo "== raw control $1 load $(sysctl -n vm.loadavg)"; node bench/playground/raw.mjs --conc 450 --sec 15; }
raw r0
for r in 1 2 3; do
  if [ $((r % 2)) -eq 1 ]; then order="1 0"; else order="0 1"; fi
  for h in $order; do echo "== B2 hostLoad=$h r$r load $(sysctl -n vm.loadavg)"; $R --host-load $h --label q-b2-h$h-r$r 2>&1 | grep -E "offered|object threads|errors"; done
  raw r$r
done
