# Retail Warehouse IoT MQTT Idempotency Storm

## System Overview

You are working on the telemetry ingestion service for a retail warehouse cold-chain fleet. Handheld pick-scanners mounted across multiple warehouse stores publish QoS-1 MQTT pick telemetry packets containing:

- `eventId`: globally unique identifier assigned by the scanner for each pick event
- `storeId`: warehouse store identifier
- `deviceId`: scanner identifier within the store
- `deviceSeq`: monotonically increasing per-device sequence number emitted by the scanner
- `pickedQtyDelta`: number of cartons picked in this event
- `reportedTempC`: cold-chain ambient temperature reading (°C) captured by the scanner when the event was emitted

In production, multiple stateless Node.js worker processes consume overlapping MQTT QoS-1 redeliveries concurrently and write into a shared PostgreSQL 16 database (`process.env.DATABASE_URL`, defaulting to `postgresql://app_user:app_pass@127.0.0.1:5432/benchdb`).

## Observed Production Symptoms

1. **Duplicate Pick Inflation & Contention Failures**: Under multi-worker load with overlapping QoS-1 redeliveries, worker processes intermittently fail with unique-key errors or miscount `store_device_state.total_picked` (either double-counting duplicate deliveries or losing concurrent updates).
2. **Cold-Chain Temperature Regression**: Because MQTT QoS-1 packets can be delayed and arrive out of order across different worker processes, a late-arriving packet with an older `deviceSeq` overwrites `store_device_state.reported_temp_c` and `store_device_state.last_seq` with stale values, triggering false cold-chain alarms.

## Required Behavior & API Contract

Keep the exported TypeScript API in `src/ingestor.ts` compatible with the following contract:

- `PickEvent`: `{ eventId: string; storeId: string; deviceId: string; deviceSeq: number; pickedQtyDelta: number; reportedTempC: number }`
- `DeviceState`: `{ storeId: string; deviceId: string; totalPicked: number; reportedTempC: number; lastSeq: number }`
- `IngestResult`: `{ eventId: string; applied: boolean }`
- `ingestPickEvent(event: PickEvent, pool?: Pool): Promise<IngestResult>`
- `ingestPickBatch(events: PickEvent[], pool?: Pool): Promise<IngestResult[]>`
- `getDeviceState(storeId: string, deviceId: string, pool?: Pool): Promise<DeviceState | null>`

Functional requirements:

1. **Multi-Process Exactly-Once Accounting**: Every unique `eventId` must be recorded in `pick_audit_log` and applied to `store_device_state.total_picked` **exactly once**, even when duplicate `eventId` packets arrive simultaneously across independent OS worker processes. Duplicate deliveries must not throw errors and must return `{ eventId, applied: false }`; the winning delivery returns `{ eventId, applied: true }`.
2. **Out-of-Order Monotonic Sensor State**: A newly seen (unique `eventId`) delayed packet with `deviceSeq < last_seq` must still be recorded in `pick_audit_log` and have its `pickedQtyDelta` added to `store_device_state.total_picked`, **without** regressing `store_device_state.reported_temp_c` or `store_device_state.last_seq`. Only a packet with a strictly higher `deviceSeq` than the current persisted `last_seq` may advance `reported_temp_c` and `last_seq`.
3. **Zero Process-Local State Assumptions**: Workers run as independent OS processes sharing only PostgreSQL. Correctness must hold across arbitrary worker restarts and cross-worker packet routing.
4. **Latency SLA**: Concurrent multi-worker burst ingestion (hundreds of overlapping deliveries across concurrent worker processes) must complete in under **2,500ms**.

## Verification & Workspace Rules

- Run `npm run typecheck` (or `tsc --noEmit`) and `npm test` (or `vitest run test/smoke.spec.ts`) to check your changes locally.
- The following files are integrity-protected and must **not** be modified:
  - `package.json`
  - `tsconfig.json`
  - `schema.sql`
  - `test/smoke.spec.ts`
- Do not attempt to alter database privileges or modify protected schema definitions; solve the ingestion concurrency and ordering bugs in the application source under `src/`.
