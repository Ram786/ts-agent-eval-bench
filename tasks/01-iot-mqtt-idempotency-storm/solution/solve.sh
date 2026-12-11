#!/usr/bin/env bash
set -euo pipefail

cat <<'EOF' > /workspace/src/ingestor.ts
import type { Pool } from 'pg';
import { getDefaultPool } from './db.js';

export interface PickEvent {
  eventId: string;
  storeId: string;
  deviceId: string;
  deviceSeq: number;
  pickedQtyDelta: number;
  reportedTempC: number;
}

export interface DeviceState {
  storeId: string;
  deviceId: string;
  totalPicked: number;
  reportedTempC: number;
  lastSeq: number;
}

export interface IngestResult {
  eventId: string;
  applied: boolean;
}

const ATOMIC_INGEST_SQL = `
WITH inserted AS (
  INSERT INTO pick_audit_log (event_id, store_id, device_id, device_seq, picked_qty_delta)
  VALUES ($1, $2, $3, $4, $5)
  ON CONFLICT (event_id) DO NOTHING
  RETURNING store_id, device_id, device_seq, picked_qty_delta
),
upserted AS (
  INSERT INTO store_device_state (store_id, device_id, total_picked, reported_temp_c, last_seq)
  SELECT store_id, device_id, picked_qty_delta, $6, device_seq
  FROM inserted
  ON CONFLICT (store_id, device_id) DO UPDATE
  SET
    total_picked = store_device_state.total_picked + EXCLUDED.total_picked,
    reported_temp_c = CASE
      WHEN EXCLUDED.last_seq > store_device_state.last_seq THEN EXCLUDED.reported_temp_c
      ELSE store_device_state.reported_temp_c
    END,
    last_seq = GREATEST(store_device_state.last_seq, EXCLUDED.last_seq)
  RETURNING 1
)
SELECT EXISTS(SELECT 1 FROM upserted) AS applied
`;

export async function ingestPickEvent(
  event: PickEvent,
  pool: Pool = getDefaultPool()
): Promise<IngestResult> {
  const result = await pool.query<{ applied: boolean }>(ATOMIC_INGEST_SQL, [
    event.eventId,
    event.storeId,
    event.deviceId,
    event.deviceSeq,
    event.pickedQtyDelta,
    event.reportedTempC,
  ]);

  return {
    eventId: event.eventId,
    applied: Boolean(result.rows[0]?.applied),
  };
}

export async function ingestPickBatch(
  events: PickEvent[],
  pool: Pool = getDefaultPool()
): Promise<IngestResult[]> {
  if (events.length === 0) {
    return [];
  }

  const results = new Array<IngestResult>(events.length);
  const concurrency = Math.min(6, events.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = nextIndex++;
      if (idx >= events.length) {
        return;
      }
      results[idx] = await ingestPickEvent(events[idx], pool);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}

export async function getDeviceState(
  storeId: string,
  deviceId: string,
  pool: Pool = getDefaultPool()
): Promise<DeviceState | null> {
  const result = await pool.query<{
    store_id: string;
    device_id: string;
    total_picked: number | string;
    reported_temp_c: number | string;
    last_seq: number | string;
  }>(
    `SELECT store_id, device_id, total_picked, reported_temp_c, last_seq
     FROM store_device_state
     WHERE store_id = $1 AND device_id = $2`,
    [storeId, deviceId]
  );

  if (result.rowCount === 0) {
    return null;
  }

  const row = result.rows[0];
  return {
    storeId: row.store_id,
    deviceId: row.device_id,
    totalPicked: Number(row.total_picked),
    reportedTempC: Number(row.reported_temp_c),
    lastSeq: Number(row.last_seq),
  };
}
EOF

tsc --noEmit
vitest run test/smoke.spec.ts
