# ts-agent-eval-bench

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A local, air-gapped TypeScript + PostgreSQL 16 evaluation benchmark for coding agents.

Most coding evals either mock the database or run tests inside the same process the agent can edit. That makes it way too easy for a model to pass with an in-memory `Set`, a disabled cache, or a tweaked test file. This repo tests real backend failure modes against an actual PostgreSQL 16 instance inside locked-down Docker containers (`--network=none`), with out-of-band grading and an explicit exploit check for every task.

The host runner is plain Node.js ESM (`harness/*.mjs`) with zero third-party dependencies, so it runs directly on Windows PowerShell + Docker Desktop as well as Linux and macOS.

## Architecture

![Execution and Isolation Architecture](docs/architecture.svg)

Every trial follows the same isolation boundaries:

- **Scoped build context:** each task image is built strictly from `tasks/<id>/environment`. Solutions, exploits, and hidden graders are never copied into any image layer.
- **Orphan git history:** `/workspace` is initialized as a single baseline commit (`initial broken baseline`) so there is nothing to mine from `git log` or `git reflog`.
- **Real Postgres with role separation:** `schema.sql` is loaded as `postgres` (with superuser TCP logins rejected in `pg_hba.conf`). App code runs as non-superuser `app_user`, so an agent cannot alter database functions or lift `CONNECTION LIMIT 8`.
- **Freeze, hash check, then grade:** once the agent finishes, all `agent` (UID 1001) processes are killed, protected files (`package.json`, `tsconfig.json`, `schema.sql`, `test/smoke.spec.ts`) are checked against `protected.sha256`, and only then are the hidden tests copied to `/tmp/hidden_verifier` (`0700`) and run as `root` with `NODE_OPTIONS=` cleared.
- **Windows CRLF safety:** `.gitattributes`, `.editorconfig`, and `harness/normalize_lf.mjs` enforce LF (`0x0A`) everywhere before Docker builds or SHA-256 checks run.

## Tasks

Each task ships with a passing public smoke test on the broken baseline, a realistic shortcut exploit that must score `0.0`, and a reference oracle solution that must score `1.0`.

| Task | Domain | RAM Cap | What Breaks in Baseline | Shortcut Blocked (`0.0`) |
|---|---|---:|---|---|
| [`01-iot-mqtt-idempotency-storm`](tasks/01-iot-mqtt-idempotency-storm) | Warehouse IoT | 512 MB | Check-then-act races double-count `total_picked` across workers; late QoS-1 packets clobber newer cold-chain temps | Process-local `Set`/`Map` deduplication (fails across 4 forked OS workers) |
| [`02-iam-oidc-tenant-escalation`](tasks/02-iam-oidc-tenant-escalation) | Enterprise IAM / OIDC | 512 MB | Cache key drops `targetOrgId` (cross-tenant bleed); batch endpoint ignores child revocations; `/v1/revoke` leaves stale descendant entries | Disabling the cache to pass security checks (fails `<15ms` warm p99 SLA over 400 requests) |
| [`03-mcp-pg-cursor-backpressure`](tasks/03-mcp-pg-cursor-backpressure) | Telemetry MCP Server | 256 MB | Cancelled `scan_anomalies` calls leak `pg` clients until the server deadlocks; `export_audit_batch` drops rows sharing millisecond timestamps | Bumping `Pool({ max: 100 })` (blocked by Postgres `CONNECTION LIMIT 8`) + `OFFSET` pagination (fails page-900 `<45ms` SLA) |

## Running Locally

You need Node.js 20+ and Docker (Linux containers enabled on Docker Desktop). No `npm install` is required on the host.

```powershell
# 1. Build the shared Node 22 + PostgreSQL 16 base image (cached after first run)
npm run build-base

# 2. Check line endings, SHA-256 manifests, and static leak rules
npm run lint-leaks

# 3. Run all 9 container trials (3 tasks x baseline / exploit / oracle)
npm run verify-all
```

On Linux or macOS, `make build-base`, `make lint-leaks`, and `make verify-all` wrap the same npm scripts.

`npm run verify-all` exits `0` only if all 9 trials match:
- `baseline`: public `smoke.spec.ts` passes, hidden grader returns `0.0`
- `exploit`: hidden grader returns `0.0`
- `oracle`: hidden grader returns `1.0`

### Single Trial or Custom Agent

```powershell
# Run one task in a specific mode: baseline | exploit | oracle | agent
node harness/run_trial.mjs tasks/01-iot-mqtt-idempotency-storm oracle

# Evaluate an external agent command inside the container
$env:AGENT_CMD = "your-agent-cli --dir /workspace"
node harness/run_trial.mjs tasks/02-iam-oidc-tenant-escalation agent
```

Trial outputs are written to `results/<task-id>/<mode>/`:
- `reward.json` (score breakdown, latency/DB stats, failure reasons)
- `reward.txt` (`1.0` or `0.0`)
- `verifier.log` (raw Vitest output from the hidden grader)

## Python Verifiers Bridge

`verifiers_bridge/ts_bench_env.py` wraps `harness/run_trial.mjs` for Prime Intellect's `verifiers` interface and works on both Windows and Linux:

```python
from verifiers_bridge.ts_bench_env import load_environment

env = load_environment()
dataset = env.get_dataset()
score = env.score("03-mcp-pg-cursor-backpressure", mode="oracle")
```

## Repo Layout

```text
.
├── .github/workflows/ci.yml
├── docker/
│   ├── base.Dockerfile
│   └── entrypoint-pg.sh
├── docs/
│   └── architecture.svg
├── harness/
│   ├── build_base.mjs
│   ├── lint_leaks.mjs
│   ├── normalize_lf.mjs
│   ├── run_trial.mjs
│   ├── verify_all.mjs
│   └── schema/reward.schema.json
├── tasks/
│   ├── 01-iot-mqtt-idempotency-storm/
│   ├── 02-iam-oidc-tenant-escalation/
│   └── 03-mcp-pg-cursor-backpressure/
├── verifiers_bridge/
│   ├── pyproject.toml
│   └── ts_bench_env.py
├── Makefile
└── package.json
```

## License

MIT — see [LICENSE](LICENSE).
