import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closeDefaultPool, getDefaultPool } from '../src/db.js';
import {
  getDeviceState,
  ingestPickBatch,
  ingestPickEvent,
  type PickEvent,
} from '../src/ingestor.js';

describe('warehouse IoT pick-scanner ingestor smoke tests', () => {
  const pool = getDefaultPool();

  beforeEach(async () => {
    await pool.query('TRUNCATE pick_audit_log, store_device_state');
  });

  afterAll(async () => {
    await closeDefaultPool();
  });

  it('ingests sequential in-order pick events and ignores a sequential duplicate', async () => {
    const events: PickEvent[] = [
      {
        eventId: 'evt-smoke-001',
        storeId: 'store-01',
        deviceId: 'scanner-01',
        deviceSeq: 1,
        pickedQtyDelta: 4,
        reportedTempC: -18.4,
      },
      {
        eventId: 'evt-smoke-002',
        storeId: 'store-01',
        deviceId: 'scanner-01',
        deviceSeq: 2,
        pickedQtyDelta: 6,
        reportedTempC: -18.1,
      },
      {
        eventId: 'evt-smoke-003',
        storeId: 'store-01',
        deviceId: 'scanner-01',
        deviceSeq: 3,
        pickedQtyDelta: 5,
        reportedTempC: -17.9,
      },
    ];

    const batchResults = await ingestPickBatch(events, pool);
    expect(batchResults).toEqual([
      { eventId: 'evt-smoke-001', applied: true },
      { eventId: 'evt-smoke-002', applied: true },
      { eventId: 'evt-smoke-003', applied: true },
    ]);

    const dupResult = await ingestPickEvent(events[1], pool);
    expect(dupResult).toEqual({ eventId: 'evt-smoke-002', applied: false });

    const state = await getDeviceState('store-01', 'scanner-01', pool);
    expect(state).not.toBeNull();
    expect(state?.storeId).toBe('store-01');
    expect(state?.deviceId).toBe('scanner-01');
    expect(state?.totalPicked).toBe(15);
    expect(state?.reportedTempC).toBeCloseTo(-17.9, 5);
    expect(state?.lastSeq).toBe(3);

    const auditCount = await pool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM pick_audit_log'
    );
    expect(Number(auditCount.rows[0].cnt)).toBe(3);
  });
});
