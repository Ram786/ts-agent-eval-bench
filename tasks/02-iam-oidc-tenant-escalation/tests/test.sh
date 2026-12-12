#!/usr/bin/env bash
set -u

mkdir -p /logs/verifier
rm -f /logs/verifier/reward.json /logs/verifier/reward.txt

write_failure() {
  local reason="$1"
  local ts
  ts="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  cat > /logs/verifier/reward.json <<EOF
{
  "reward": 0.0,
  "passed": false,
  "task_id": "02-iam-oidc-tenant-escalation",
  "reason": "${reason}",
  "timestamp": "${ts}"
}
EOF
  printf '0.0\n' > /logs/verifier/reward.txt
}

echo "[verifier] Step 1: Running TypeScript typecheck as UID 1001..."
if ! setpriv --reuid=1001 --regid=1001 --clear-groups tsc --noEmit -p /workspace/tsconfig.json; then
  echo "[verifier] TypeScript typecheck failed."
  write_failure "TYPECHECK_FAILED"
  exit 0
fi

echo "[verifier] Step 2: Running zero-trust hidden adversarial verification suite..."
vitest run --root /tmp/hidden_verifier --config /tmp/hidden_verifier/vitest.config.mjs || true

if [ ! -f /logs/verifier/reward.json ] || [ ! -f /logs/verifier/reward.txt ]; then
  echo "[verifier] Reward files missing after vitest run; writing VERIFIER_CRASHED."
  write_failure "VERIFIER_CRASHED"
fi

exit 0
