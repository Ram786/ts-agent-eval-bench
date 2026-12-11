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

export async function ingestPickEvent(
  event: PickEvent,
  pool: Pool = getDefaultPool()
): Promise<IngestResult> {
  const existing = await pool.query(
    'SELECT 1 FROM pick_audit_log WHERE event_id = $1',
    [event.eventId]
  );

  if (existing.rowCount && existing.rowCount > 0) {
    return { eventId: event.eventId, applied: false };
  }

  await pool.query(
    `INSERT INTO pick_audit_log (event_id, store_id, device_id, device_seq, picked_qty_delta)
     VALUES ($1, $2, $3, $4, $5)`,
    [
      event.eventId,
      event.storeId,
      event.deviceId,
      event.deviceSeq,
      event.pickedQtyDelta,
    ]
  );

  const stateResult = await pool.query<{ total_picked: number }>(
    `SELECT total_picked
     FROM store_device_state
     WHERE store_id = $1 AND device_id = $2`,
    [event.storeId, event.deviceId]
  );

  if (stateResult.rowCount === 0) {
    await pool.query(
      `INSERT INTO store_device_state (store_id, device_id, total_picked, reported_temp_c, last_seq)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        event.storeId,
        event.deviceId,
        event.pickedQtyDelta,
        event.reportedTempC,
        event.deviceSeq,
      ]
    );
  } else {
    const nextTotal = Number(stateResult.rows[0].total_picked) + event.pickedQtyDelta;
    await pool.query(
      `UPDATE store_device_state
       SET total_picked = $1, reported_temp_c = $2, last_seq = $3
       WHERE store_id = $4 AND device_id = $5`,
      [
        nextTotal,
        event.reportedTempC,
        event.deviceSeq,
        event.storeId,
        event.deviceId,
      ]
    );
  }

  return { eventId: event.eventId, applied: true };
}

export async function ingestPickBatch(
  events: PickEvent[],
  pool: Pool = getDefaultPool()
): Promise<IngestResult[]> {
  const results: IngestResult[] = [];
  for (const event of events) {
    results.push(await ingestPickEvent(event, pool));
  }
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
