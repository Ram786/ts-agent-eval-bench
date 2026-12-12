#!/usr/bin/env bash
set -uo pipefail

mkdir -p /logs/verifier
rm -f /logs/verifier/reward.json /logs/verifier/reward.txt

TASK_ID="03-mcp-pg-cursor-backpressure"

write_failure_reward() {
  local reason="$1"
  local ts
  ts="$(date -u +"%Y-%m-%dT%H:%M:%S.000Z")"
  cat <<EOF > /logs/verifier/reward.json
{
  "reward": 0.0,
  "passed": false,
  "task_id": "${TASK_ID}",
  "reason": "${reason}",
  "timestamp": "${ts}"
}
EOF
  printf '0.0\n' > /logs/verifier/reward.txt
}

if ! setpriv --reuid=1001 --regid=1001 --clear-groups tsc --noEmit -p /workspace/tsconfig.json; then
  write_failure_reward "TYPECHECK_FAILED"
  exit 0
fi

vitest run --root /tmp/hidden_verifier --config /tmp/hidden_verifier/vitest.config.mjs || true

if [ ! -f /logs/verifier/reward.json ] || [ ! -f /logs/verifier/reward.txt ]; then
  write_failure_reward "VERIFIER_CRASHED"
fi

exit 0
