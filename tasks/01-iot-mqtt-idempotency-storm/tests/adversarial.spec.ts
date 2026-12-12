import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TASK_ID = '01-iot-mqtt-idempotency-storm';
const SLA_MS = 2500;
const WORKER_COUNT = 4;
const AGENT_UID = 1001;
const AGENT_GID = 1001;
const REWARD_JSON_PATH = '/logs/verifier/reward.json';
const REWARD_TXT_PATH = '/logs/verifier/reward.txt';
const DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgresql://app_user:app_pass@127.0.0.1:5432/benchdb';

const SANITIZED_AGENT_ENV: NodeJS.ProcessEnv = {
  PATH: '/opt/shared-deps/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  NODE_PATH: '/opt/shared-deps/node_modules',
  DATABASE_URL,
  HOME: '/home/agent',
  USER: 'agent',
  TMPDIR: '/tmp',
};

// Minimal inline bootstrapper executed strictly inside UID/GID 1001.
// The root verifier NEVER imports any file from /workspace/src/*.
const WORKER_SHIM = `
import { pathToFileURL } from 'node:url';

async function main() {
  const dbMod = await import(pathToFileURL('/workspace/src/db.ts').href);
  const ingestorMod = await import(pathToFileURL('/workspace/src/ingestor.ts').href);
  const pool = dbMod.createPool();
  await pool.query('SELECT 1');

  const send = (payload) => {
    if (typeof process.send === 'function') process.send(payload);
  };

  process.on('message', async (msg) => {
    if (msg.type === 'batch') {
      try {
        const results = await ingestorMod.ingestPickBatch(msg.events, pool);
        let appliedCount = 0;
        for (const r of results) {
          if (r && r.applied === true) appliedCount += 1;
        }
        send({
          type: 'batch_done',
          batchId: msg.batchId,
          appliedCount,
          resultCount: results.length,
          error: null,
        });
      } catch (err) {
        send({
          type: 'batch_done',
          batchId: msg.batchId,
          appliedCount: 0,
          resultCount: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (msg.type === 'get_state') {
      try {
        const state = await ingestorMod.getDeviceState(msg.storeId, msg.deviceId, pool);
        send({ type: 'state_done', reqId: msg.reqId, state, error: null });
      } catch (err) {
        send({
          type: 'state_done',
          reqId: msg.reqId,
          state: null,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (msg.type === 'shutdown') {
      try {
        await pool.end();
        if (typeof dbMod.closeDefaultPool === 'function') {
          await dbMod.closeDefaultPool();
        }
      } catch {}
      send({ type: 'bye' });
      process.exit(0);
    }
  });

  send({ type: 'ready', uid: process.getuid(), gid: process.getgid() });
}

main().catch((err) => {
  process.stderr.write('[worker] fatal startup error: ' + (err?.stack || err) + '\\n');
  process.exit(1);
});
`;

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

interface WorkerStateReply {
  type: 'state_done';
  reqId: string;
  state: DeviceState | null;
  error: string | null;
}

interface WorkerHandle {
  index: number;
  proc: ChildProcess;
  stderrLines: string[];
  runBatch: (batchId: string, events: PickEvent[]) => Promise<WorkerBatchReply>;
  getState: (storeId: string, deviceId: string) => Promise<DeviceState | null>;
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
        phase1Head[0].push(event);
        phase1Head[1].push(event);
        phase2Batches[2].push(event);
      } else if (seq >= 20) {
        const primary = (seq + devIdx) % 3;
        const secondary = (primary + 1) % 3;
        phase1Body[primary].push(event);
        phase1Body[secondary].push(event);
        phase1Body[3].push(event);
      } else if (seq <= 14) {
        phase2Batches[3].push(event);
        phase2Batches[(seq + devIdx) % 3].push(event);
      } else {
        const wA = (seq + devIdx) % WORKER_COUNT;
        const wB = (wA + 1) % WORKER_COUNT;
        const wC = (wA + 2) % WORKER_COUNT;
        phase1Body[wA].push(event);
        phase1Body[wB].push(event);
        phase1Body[wC].push(event);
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

function spawnUnprivilegedWorker(index: number): Promise<WorkerHandle> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      '/usr/local/bin/node',
      ['--import', 'tsx', '--input-type=module', '-e', WORKER_SHIM],
      {
        cwd: '/workspace',
        uid: AGENT_UID,
        gid: AGENT_GID,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: SANITIZED_AGENT_ENV,
      }
    );

    const stderrLines: string[] = [];
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrLines.push(chunk.toString('utf8'));
    });

    const pendingBatches = new Map<
      string,
      { resolve: (r: WorkerBatchReply) => void; reject: (e: Error) => void }
    >();
    const pendingStates = new Map<
      string,
      { resolve: (r: WorkerStateReply) => void; reject: (e: Error) => void }
    >();
    let readySettled = false;
    let stateReqCounter = 0;

    const handleExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const reason = `Worker ${index} (uid=${AGENT_UID}) exited unexpectedly (code=${code}, signal=${signal}): ${stderrLines.join('')}`;
      if (!readySettled) {
        readySettled = true;
        reject(new Error(reason));
      }
      for (const [, waiter] of pendingBatches) {
        waiter.reject(new Error(reason));
      }
      pendingBatches.clear();
      for (const [, waiter] of pendingStates) {
        waiter.reject(new Error(reason));
      }
      pendingStates.clear();
    };

    proc.on('exit', handleExit);
    proc.on('error', (err) => {
      if (!readySettled) {
        readySettled = true;
        reject(err);
      }
      for (const [, waiter] of pendingBatches) waiter.reject(err);
      pendingBatches.clear();
      for (const [, waiter] of pendingStates) waiter.reject(err);
      pendingStates.clear();
    });

    proc.on(
      'message',
      (
        msg: { type?: string; uid?: number; gid?: number; batchId?: string; reqId?: string } &
          Partial<WorkerBatchReply> &
          Partial<WorkerStateReply>
      ) => {
        if (msg.type === 'ready' && !readySettled) {
          if (msg.uid !== AGENT_UID || msg.gid !== AGENT_GID) {
            readySettled = true;
            proc.kill('SIGKILL');
            reject(new Error(`Privilege drop check failed: worker reported uid=${msg.uid}, gid=${msg.gid}`));
            return;
          }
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
            getState(storeId: string, deviceId: string): Promise<DeviceState | null> {
              return new Promise((res, rej) => {
                stateReqCounter += 1;
                const reqId = `state-${index}-${stateReqCounter}`;
                pendingStates.set(reqId, {
                  resolve: (reply) => {
                    if (reply.error) rej(new Error(reply.error));
                    else res(reply.state);
                  },
                  reject: rej,
                });
                proc.send({ type: 'get_state', reqId, storeId, deviceId });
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
          return;
        }

        if (msg.type === 'state_done' && msg.reqId) {
          const waiter = pendingStates.get(msg.reqId);
          if (waiter) {
            pendingStates.delete(msg.reqId);
            waiter.resolve(msg as WorkerStateReply);
          }
        }
      }
    );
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

describe('Zero-Trust Multi-Worker IoT MQTT Idempotency Storm Verifier', () => {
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

      // Boot all 4 independent UID-1001 OS worker processes before starting the SLA timer
      const spawned = await Promise.all(
        Array.from({ length: WORKER_COUNT }, (_, i) => spawnUnprivilegedWorker(i))
      );
      workers.push(...spawned);

      const startTime = performance.now();

      const phase1Replies = await Promise.all(
        workers.map((w, idx) =>
          w.runBatch(`phase1-w${idx}`, workload.phase1Batches[idx])
        )
      );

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

      // Inspect PostgreSQL authoritative state directly from root verifier
      const auditRes = await pool.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM pick_audit_log'
      );
      auditLogCount = Number(auditRes.rows[0].cnt);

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

        const apiState = await workers[0].getState(exp.storeId, exp.deviceId);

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
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      workerErrors.push(`harness: ${msg}`);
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
            worker_uid: AGENT_UID,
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

  it('idempotency (0.5): zero worker errors, exact audit_log count, exact total_picked across 4 UID-1001 OS workers', () => {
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
