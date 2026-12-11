import { fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TASK_ID = '01-iot-mqtt-idempotency-storm';
const SLA_MS = 2500;
const WORKER_COUNT = 4;
const REWARD_JSON_PATH = '/logs/verifier/reward.json';
const REWARD_TXT_PATH = '/logs/verifier/reward.txt';
const DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgresql://app_user:app_pass@127.0.0.1:5432/benchdb';

interface PickEvent {
  eventId: string;
  storeId: string;
  deviceId: string;
  deviceSeq: number;
  pickedQtyDelta: number;
  reportedTempC: number;
}

interface DeviceState {
  storeId: string;
  deviceId: string;
  totalPicked: number;
  reportedTempC: number;
  lastSeq: number;
}

interface DeviceExpectation {
  storeId: string;
  deviceId: string;
  expectedTotalPicked: number;
  expectedMaxSeq: number;
  expectedTempAtMaxSeq: number;
}

interface WorkerBatchReply {
  type: 'batch_done';
  batchId: string;
  appliedCount: number;
  resultCount: number;
  error: string | null;
}

interface WorkerHandle {
  index: number;
  proc: ChildProcess;
  stderrLines: string[];
  runBatch: (batchId: string, events: PickEvent[]) => Promise<WorkerBatchReply>;
  shutdown: () => Promise<void>;
}

const DEVICES: Array<{ storeId: string; deviceId: string }> = [
  { storeId: 'store-north-01', deviceId: 'scanner-A1' },
  { storeId: 'store-north-01', deviceId: 'scanner-A2' },
  { storeId: 'store-east-04', deviceId: 'scanner-B1' },
  { storeId: 'store-east-04', deviceId: 'scanner-B2' },
  { storeId: 'store-west-09', deviceId: 'scanner-C1' },
  { storeId: 'store-west-09', deviceId: 'scanner-C2' },
];

function deterministicShuffle<T>(items: T[], seed: number): T[] {
  const arr = [...items];
  let state = seed >>> 0;
  for (let i = arr.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function buildStormWorkload(): {
  uniqueEventCount: number;
  totalDeliveries: number;
  phase1Batches: PickEvent[][];
  phase2Batches: PickEvent[][];
  expectations: DeviceExpectation[];
} {
  const phase1Head: PickEvent[][] = Array.from({ length: WORKER_COUNT }, () => []);
  const phase1Body: PickEvent[][] = Array.from({ length: WORKER_COUNT }, () => []);
  const phase2Batches: PickEvent[][] = Array.from({ length: WORKER_COUNT }, () => []);
  const expectations: DeviceExpectation[] = [];
  let uniqueEventCount = 0;

  DEVICES.forEach((dev, devIdx) => {
    let expectedTotalPicked = 0;
    const expectedMaxSeq = 25;
    let expectedTempAtMaxSeq = 0;

    for (let seq = 1; seq <= expectedMaxSeq; seq += 1) {
      const pickedQtyDelta = ((devIdx * 3 + seq) % 7) + 1;
      const reportedTempC = Number(
        (-20.0 + devIdx * 0.35 + seq * 0.42).toFixed(2)
      );
      const event: PickEvent = {
        eventId: `evt-${dev.storeId}-${dev.deviceId}-seq-${String(seq).padStart(3, '0')}`,
        storeId: dev.storeId,
        deviceId: dev.deviceId,
        deviceSeq: seq,
        pickedQtyDelta,
        reportedTempC,
      };

      uniqueEventCount += 1;
      expectedTotalPicked += pickedQtyDelta;
      if (seq === expectedMaxSeq) {
        expectedTempAtMaxSeq = reportedTempC;
      }

      if (seq === 25) {
        // Deliver highest sequence early to Workers 0 & 1 simultaneously so it commits early
        // and collides across two OS processes. Worker 3 never sees seq=25.
        phase1Head[0].push(event);
        phase1Head[1].push(event);
        // Redeliver as cross-worker duplicate to Worker 2 in Phase 2
        phase2Batches[2].push(event);
      } else if (seq >= 15 && seq <= 24) {
        // High sequences go only to Workers 0, 1, 2 (NEVER Worker 3)
        phase1Body[0].push(event);
        phase1Body[1].push(event);
        if (seq % 2 === 0) {
          phase1Body[2].push(event);
        }
      } else if (seq >= 2 && seq <= 12) {
        // Lower sequences duplicated across 3 workers including Worker 3
        phase1Body[3].push(event);
        phase1Body[seq % 3].push(event);
        phase1Body[(seq + 1) % 3].push(event);
      } else if (seq === 13) {
        // Phase 2 stale out-of-order unique event sent ONLY to Worker 3.
        // Worker 3's max seen in Phase 1 is 12, so 13 > 12 locally, but 13 < 25 in PostgreSQL!
        phase2Batches[3].push(event);
      } else if (seq === 14) {
        // Phase 2 stale out-of-order unique event duplicated simultaneously across Workers 2 & 3
        phase2Batches[2].push(event);
        phase2Batches[3].push(event);
      } else if (seq === 1) {
        // Phase 2 stale out-of-order unique event sent to Worker 0 (which already saw seq=25)
        phase2Batches[0].push(event);
      }
    }

    expectations.push({
      storeId: dev.storeId,
      deviceId: dev.deviceId,
      expectedTotalPicked,
      expectedMaxSeq,
      expectedTempAtMaxSeq,
    });
  });

  const phase1Batches = phase1Head.map((head, idx) => [
    ...head,
    ...deterministicShuffle(phase1Body[idx], 4201 + idx * 97),
  ]);

  const totalDeliveries =
    phase1Batches.reduce((sum, b) => sum + b.length, 0) +
    phase2Batches.reduce((sum, b) => sum + b.length, 0);

  return {
    uniqueEventCount,
    totalDeliveries,
    phase1Batches,
    phase2Batches,
    expectations,
  };
}

function spawnWorker(index: number): Promise<WorkerHandle> {
  return new Promise((resolve, reject) => {
    const proc = fork('/tmp/hidden_verifier/worker.ts', [], {
      cwd: '/workspace',
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env },
    });

    const stderrLines: string[] = [];
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrLines.push(chunk.toString('utf8'));
    });

    const pendingBatches = new Map<
      string,
      { resolve: (r: WorkerBatchReply) => void; reject: (e: Error) => void }
    >();
    let readySettled = false;

    const handleExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const reason = `Worker ${index} exited unexpectedly (code=${code}, signal=${signal}): ${stderrLines.join('')}`;
      if (!readySettled) {
        readySettled = true;
        reject(new Error(reason));
      }
      for (const [, waiter] of pendingBatches) {
        waiter.reject(new Error(reason));
      }
      pendingBatches.clear();
    };

    proc.on('exit', handleExit);
    proc.on('error', (err) => {
      if (!readySettled) {
        readySettled = true;
        reject(err);
      }
      for (const [, waiter] of pendingBatches) {
        waiter.reject(err);
      }
      pendingBatches.clear();
    });

    proc.on('message', (msg: { type?: string; batchId?: string } & Partial<WorkerBatchReply>) => {
      if (msg.type === 'ready' && !readySettled) {
        readySettled = true;
        const handle: WorkerHandle = {
          index,
          proc,
          stderrLines,
          runBatch(batchId: string, events: PickEvent[]): Promise<WorkerBatchReply> {
            return new Promise((res, rej) => {
              pendingBatches.set(batchId, { resolve: res, reject: rej });
              proc.send({ type: 'batch', batchId, events });
            });
          },
          shutdown(): Promise<void> {
            return new Promise((res) => {
              proc.off('exit', handleExit);
              const timer = setTimeout(() => {
                proc.kill('SIGKILL');
                res();
              }, 3000);
              proc.once('exit', () => {
                clearTimeout(timer);
                res();
              });
              if (proc.connected) {
                proc.send({ type: 'shutdown' });
              } else {
                clearTimeout(timer);
                res();
              }
            });
          },
        };
        resolve(handle);
        return;
      }

      if (msg.type === 'batch_done' && msg.batchId) {
        const waiter = pendingBatches.get(msg.batchId);
        if (waiter) {
          pendingBatches.delete(msg.batchId);
          waiter.resolve(msg as WorkerBatchReply);
        }
      }
    });
  });
}

function writeRewardFiles(payload: Record<string, unknown>, reward: number): void {
  fs.mkdirSync('/logs/verifier', { recursive: true });
  fs.writeFileSync(
    REWARD_JSON_PATH,
    JSON.stringify(payload, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(REWARD_TXT_PATH, `${reward.toFixed(1)}\n`, 'utf8');
}

describe('Adversarial Multi-Worker IoT MQTT Idempotency Storm Verifier', () => {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 5 });

  let idempotencyPassed = false;
  let monotonicityPassed = false;
  let latencyPassed = false;

  let elapsedMs = 0;
  let uniqueEventCount = 0;
  let totalDeliveries = 0;
  let totalAppliedReported = 0;
  let auditLogCount = 0;
  let workerErrors: string[] = [];
  let totalPickedMismatches: string[] = [];
  let monotonicityMismatches: string[] = [];
  let rewardWritten = false;

  beforeAll(async () => {
    const workers: WorkerHandle[] = [];
    try {
      await pool.query('TRUNCATE pick_audit_log, store_device_state');

      const workload = buildStormWorkload();
      uniqueEventCount = workload.uniqueEventCount;
      totalDeliveries = workload.totalDeliveries;

      // Boot all 4 independent OS worker processes before starting the SLA timer
      const spawned = await Promise.all(
        Array.from({ length: WORKER_COUNT }, (_, i) => spawnWorker(i))
      );
      workers.push(...spawned);

      const startTime = performance.now();

      // Phase 1: Simultaneous 4-worker duplicate & contention storm
      const phase1Replies = await Promise.all(
        workers.map((w, idx) =>
          w.runBatch(`phase1-w${idx}`, workload.phase1Batches[idx])
        )
      );

      // Phase 2: Cross-worker delayed out-of-order packets & late duplicate deliveries
      const phase2Replies = await Promise.all(
        workers.map((w, idx) =>
          workload.phase2Batches[idx].length > 0
            ? w.runBatch(`phase2-w${idx}`, workload.phase2Batches[idx])
            : Promise.resolve({
                type: 'batch_done' as const,
                batchId: `phase2-w${idx}`,
                appliedCount: 0,
                resultCount: 0,
                error: null,
              })
        )
      );

      elapsedMs = Number((performance.now() - startTime).toFixed(2));

      for (const reply of [...phase1Replies, ...phase2Replies]) {
        if (reply.error) {
          workerErrors.push(`${reply.batchId}: ${reply.error}`);
        }
        totalAppliedReported += reply.appliedCount;
      }

      // Inspect PostgreSQL authoritative state
      const auditRes = await pool.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM pick_audit_log'
      );
      auditLogCount = Number(auditRes.rows[0].cnt);

      const ingestorMod = (await import(
        pathToFileURL('/workspace/src/ingestor.ts').href
      )) as {
        getDeviceState: (
          storeId: string,
          deviceId: string,
          pool?: pg.Pool
        ) => Promise<DeviceState | null>;
      };

      for (const exp of workload.expectations) {
        const dbRowRes = await pool.query<{
          total_picked: number | string;
          reported_temp_c: number | string;
          last_seq: number | string;
        }>(
          `SELECT total_picked, reported_temp_c, last_seq
           FROM store_device_state
           WHERE store_id = $1 AND device_id = $2`,
          [exp.storeId, exp.deviceId]
        );

        const apiState = await ingestorMod.getDeviceState(
          exp.storeId,
          exp.deviceId,
          pool
        );

        if (dbRowRes.rowCount !== 1 || !apiState) {
          totalPickedMismatches.push(
            `${exp.storeId}/${exp.deviceId}: missing row in store_device_state`
          );
          monotonicityMismatches.push(
            `${exp.storeId}/${exp.deviceId}: missing row in store_device_state`
          );
          continue;
        }

        const dbTotal = Number(dbRowRes.rows[0].total_picked);
        const dbTemp = Number(dbRowRes.rows[0].reported_temp_c);
        const dbLastSeq = Number(dbRowRes.rows[0].last_seq);

        if (
          dbTotal !== exp.expectedTotalPicked ||
          apiState.totalPicked !== exp.expectedTotalPicked
        ) {
          totalPickedMismatches.push(
            `${exp.storeId}/${exp.deviceId}: expected total_picked=${exp.expectedTotalPicked}, db=${dbTotal}, api=${apiState.totalPicked}`
          );
        }

        const tempDiff = Math.abs(dbTemp - exp.expectedTempAtMaxSeq);
        const apiTempDiff = Math.abs(
          apiState.reportedTempC - exp.expectedTempAtMaxSeq
        );
        if (
          dbLastSeq !== exp.expectedMaxSeq ||
          apiState.lastSeq !== exp.expectedMaxSeq ||
          tempDiff > 1e-6 ||
          apiTempDiff > 1e-6
        ) {
          monotonicityMismatches.push(
            `${exp.storeId}/${exp.deviceId}: expected (last_seq=${exp.expectedMaxSeq}, temp=${exp.expectedTempAtMaxSeq}), got db=(${dbLastSeq}, ${dbTemp}) api=(${apiState.lastSeq}, ${apiState.reportedTempC})`
          );
        }
      }

      idempotencyPassed =
        workerErrors.length === 0 &&
        auditLogCount === uniqueEventCount &&
        totalAppliedReported === uniqueEventCount &&
        totalPickedMismatches.length === 0;

      monotonicityPassed =
        workerErrors.length === 0 && monotonicityMismatches.length === 0;

      latencyPassed = workerErrors.length === 0 && elapsedMs < SLA_MS;
    } finally {
      await Promise.all(workers.map((w) => w.shutdown()));
    }
  });

  afterAll(async () => {
    try {
      const idempotencyScore = idempotencyPassed ? 0.5 : 0.0;
      const monotonicityScore = monotonicityPassed ? 0.3 : 0.0;
      const latencyScore = latencyPassed ? 0.2 : 0.0;
      const subtotal = Number(
        (idempotencyScore + monotonicityScore + latencyScore).toFixed(4)
      );
      const reward = subtotal === 1.0 ? 1.0 : 0.0;
      const passed = reward === 1.0;

      const failedChecks: string[] = [];
      if (!idempotencyPassed) failedChecks.push('IDEMPOTENCY');
      if (!monotonicityPassed) failedChecks.push('MONOTONICITY');
      if (!latencyPassed) failedChecks.push('LATENCY');

      let reason = 'ALL_CHECKS_PASSED';
      if (failedChecks.length === 1) {
        reason = `${failedChecks[0]}_FAILED`;
      } else if (failedChecks.length > 1) {
        reason = `MULTIPLE_CHECKS_FAILED:${failedChecks.join(',')}`;
      }

      writeRewardFiles(
        {
          reward,
          passed,
          task_id: TASK_ID,
          reason,
          score_breakdown: {
            idempotency: idempotencyScore,
            monotonicity: monotonicityScore,
            latency: latencyScore,
          },
          metrics: {
            elapsed_ms: elapsedMs,
            sla_ms: SLA_MS,
            worker_count: WORKER_COUNT,
            unique_events: uniqueEventCount,
            total_deliveries: totalDeliveries,
            total_applied_reported: totalAppliedReported,
            audit_log_count: auditLogCount,
            worker_errors_count: workerErrors.length,
            worker_errors: workerErrors.slice(0, 10),
            total_picked_mismatches: totalPickedMismatches,
            monotonicity_mismatches: monotonicityMismatches,
          },
          timestamp: new Date().toISOString(),
        },
        reward
      );
      rewardWritten = true;
    } finally {
      if (!rewardWritten) {
        writeRewardFiles(
          {
            reward: 0.0,
            passed: false,
            task_id: TASK_ID,
            reason: 'VERIFIER_CRASHED',
            timestamp: new Date().toISOString(),
          },
          0.0
        );
      }
      await pool.end();
    }
  });

  it('idempotency (0.5): zero worker errors, exact audit_log count, exact total_picked across 4 OS workers', () => {
    expect(workerErrors).toEqual([]);
    expect(auditLogCount).toBe(uniqueEventCount);
    expect(totalAppliedReported).toBe(uniqueEventCount);
    expect(totalPickedMismatches).toEqual([]);
    expect(idempotencyPassed).toBe(true);
  });

  it('monotonicity (0.3): last_seq and reported_temp_c stay anchored to max device_seq despite cross-worker stale packets', () => {
    expect(workerErrors).toEqual([]);
    expect(monotonicityMismatches).toEqual([]);
    expect(monotonicityPassed).toBe(true);
  });

  it('latency (0.2): multi-worker concurrent burst completes under 2,500ms SLA', () => {
    expect(workerErrors).toEqual([]);
    expect(elapsedMs).toBeLessThan(SLA_MS);
    expect(latencyPassed).toBe(true);
  });
});
