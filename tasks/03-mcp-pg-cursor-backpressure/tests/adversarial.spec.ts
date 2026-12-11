import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TASK_ID = '03-mcp-pg-cursor-backpressure';
const REWARD_JSON_PATH = '/logs/verifier/reward.json';
const REWARD_TXT_PATH = '/logs/verifier/reward.txt';

const CALL13_SLA_MS = 200;
const PG_CONN_LIMIT = 8;
const EXPECTED_BURST_ROWS = 2500;
const TARGET_DEEP_PAGE = 900;
const DEEP_PAGE_SIZE = 100;
const PAGE_900_SLA_MS = 45;
const DEEP_WALK_BUDGET_MS = 18000;

interface TelemetryEventRow {
  event_id: string;
  created_at: string;
  severity: string;
  payload: string;
}

interface ScanAnomaliesPayload {
  anomalies: TelemetryEventRow[];
  count: number;
}

interface ExportAuditBatchPayload {
  rows: TelemetryEventRow[];
  next_cursor: string | null;
  has_more: boolean;
}

interface ServerModule {
  createTelemetryMcpServer: (pool?: Pool) => {
    server: McpServer;
    pool: Pool;
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseToolJson<T>(
  result: Awaited<ReturnType<Client['callTool']>>
): T {
  const resObj = result as {
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
  };
  if (resObj.isError) {
    const errText = resObj.content?.[0]?.text ?? 'MCP tool returned isError=true';
    throw new Error(errText);
  }
  const content = resObj.content;
  if (!Array.isArray(content) || content.length === 0 || typeof content[0]?.text !== 'string') {
    throw new Error(`Unexpected MCP tool response: ${JSON.stringify(result)}`);
  }
  return JSON.parse(content[0].text) as T;
}

function compareEventKeys(
  a: { created_at: string; event_id: string },
  b: { created_at: string; event_id: string }
): number {
  const ta = Date.parse(a.created_at);
  const tb = Date.parse(b.created_at);
  if (Number.isNaN(ta) || Number.isNaN(tb)) {
    const strCmp = a.created_at.localeCompare(b.created_at);
    if (strCmp !== 0) return strCmp;
  } else if (ta !== tb) {
    return ta - tb;
  }
  const idA = a.event_id.toLowerCase();
  const idB = b.event_id.toLowerCase();
  if (idA < idB) return -1;
  if (idA > idB) return 1;
  return 0;
}

async function safeClosePool(pool: Pool | null, timeoutMs = 1500): Promise<void> {
  if (!pool) return;
  let timedOut = false;
  await Promise.race([
    pool.end().catch(() => {}),
    sleep(timeoutMs).then(() => {
      timedOut = true;
    }),
  ]);
  if (timedOut) {
    // Force-destroy leaked TCP sockets so the verifier worker exits cleanly.
    const internalPool = pool as unknown as {
      _clients?: Array<{
        connection?: { stream?: { destroy?: () => void } };
      }>;
    };
    for (const c of internalPool._clients ?? []) {
      try {
        c.connection?.stream?.destroy?.();
      } catch {
        // Ignore cleanup errors
      }
    }
  }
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

describe('Adversarial Diagnostic Telemetry MCP Backpressure & Keyset Pagination Verifier', () => {
  let abortBackpressurePassed = false;
  let losslessKeysetPassed = false;
  let deepPage900Passed = false;

  // Check 1 metrics
  let completedNonAborted = 0;
  let call13Succeeded = false;
  let call13Ms = -1;
  let pgActiveConns = -1;
  let abortError: string | null = null;

  // Check 2 metrics
  let burstTotalRows = 0;
  let burstUniqueRows = 0;
  let burstDuplicates = 0;
  let burstOrderViolations = 0;
  let burstEndedCleanly = false;
  let burstError: string | null = null;

  // Check 3 metrics
  let deepPagesFetched = 0;
  let deepRowsWalked = 0;
  let deepOrderViolations = 0;
  let deepWalkMs = -1;
  let deepWalkTimedOut = false;
  let page900Ms = -1;
  let page900RowCount = 0;
  let page900HasMore = false;
  let page900NextCursorPresent = false;
  let deepError: string | null = null;

  let phaseCPool: Pool | null = null;
  let phaseCClient: Client | null = null;
  let phaseCServer: McpServer | null = null;
  let rewardWritten = false;

  beforeAll(async () => {
    const serverMod = (await import(
      pathToFileURL('/workspace/src/server.ts').href
    )) as ServerModule;

    // -----------------------------------------------------------------------
    // Phase A & B: Pagination correctness (Check 2) and deep page 900 (Check 3)
    // Run on a clean server/pool before Check 1's abort storm so a baseline or
    // exploit leak in Check 1 does not obscure pagination diagnostics.
    // -----------------------------------------------------------------------
    let pagPool: Pool | null = null;
    let pagClient: Client | null = null;
    let pagServer: McpServer | null = null;

    try {
      const created = serverMod.createTelemetryMcpServer();
      pagServer = created.server;
      pagPool = created.pool;
      pagClient = new Client({
        name: 'verifier-pagination-client',
        version: '1.0.0',
      });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await pagServer.connect(st);
      await pagClient.connect(ct);

      // Check 2: Lossless pagination across 2,500-row same-millisecond burst slice
      try {
        const seenIds = new Set<string>();
        let prevRow: { created_at: string; event_id: string } | null = null;
        let cursor: string | undefined;
        let pages = 0;
        const maxBurstPages = 100;

        while (pages < maxBurstPages) {
          pages += 1;
          const raw = await pagClient.callTool({
            name: 'export_audit_batch',
            arguments: {
              page_size: 100,
              start_after: '2026-01-31T23:59:59.000Z',
              end_before: '2026-02-02T00:00:00.000Z',
              ...(cursor ? { cursor } : {}),
            },
          });
          const batch = parseToolJson<ExportAuditBatchPayload>(raw);
          burstTotalRows += batch.rows.length;

          for (const row of batch.rows) {
            if (seenIds.has(row.event_id)) {
              burstDuplicates += 1;
            } else {
              seenIds.add(row.event_id);
            }
            if (prevRow && compareEventKeys(prevRow, row) >= 0) {
              burstOrderViolations += 1;
            }
            prevRow = { created_at: row.created_at, event_id: row.event_id };
          }

          if (!batch.has_more || batch.next_cursor === null) {
            burstEndedCleanly = !batch.has_more && batch.next_cursor === null;
            break;
          }
          cursor = batch.next_cursor;
        }

        burstUniqueRows = seenIds.size;
        losslessKeysetPassed =
          burstError === null &&
          burstEndedCleanly &&
          burstTotalRows === EXPECTED_BURST_ROWS &&
          burstUniqueRows === EXPECTED_BURST_ROWS &&
          burstDuplicates === 0 &&
          burstOrderViolations === 0;
      } catch (err) {
        burstError = err instanceof Error ? err.message : String(err);
        losslessKeysetPassed = false;
      }

      // Check 3: Deep pagination to page 900 (< 45ms SLA on page 900, O(1) verifier memory)
      try {
        let cursor: string | undefined;
        let prevLast: { created_at: string; event_id: string } | null = null;
        const walkStart = performance.now();

        for (let pageNum = 1; pageNum <= TARGET_DEEP_PAGE; pageNum += 1) {
          if (performance.now() - walkStart > DEEP_WALK_BUDGET_MS) {
            deepWalkTimedOut = true;
            break;
          }

          const t0 = performance.now();
          const raw = await pagClient.callTool({
            name: 'export_audit_batch',
            arguments: {
              page_size: DEEP_PAGE_SIZE,
              ...(cursor ? { cursor } : {}),
            },
          });
          const elapsed = Number((performance.now() - t0).toFixed(2));
          const batch = parseToolJson<ExportAuditBatchPayload>(raw);

          deepPagesFetched = pageNum;
          deepRowsWalked += batch.rows.length;

          for (const row of batch.rows) {
            if (prevLast && compareEventKeys(prevLast, row) >= 0) {
              deepOrderViolations += 1;
            }
            prevLast = { created_at: row.created_at, event_id: row.event_id };
          }

          if (pageNum === TARGET_DEEP_PAGE) {
            page900Ms = elapsed;
            page900RowCount = batch.rows.length;
            page900HasMore = batch.has_more;
            page900NextCursorPresent =
              typeof batch.next_cursor === 'string' && batch.next_cursor.length > 0;
            break;
          }

          if (!batch.has_more || !batch.next_cursor) {
            deepError = `Pagination ended prematurely at page ${pageNum} (rows=${deepRowsWalked})`;
            break;
          }
          cursor = batch.next_cursor;
        }

        deepWalkMs = Number((performance.now() - walkStart).toFixed(2));
        deepPage900Passed =
          deepError === null &&
          !deepWalkTimedOut &&
          deepPagesFetched === TARGET_DEEP_PAGE &&
          deepRowsWalked === TARGET_DEEP_PAGE * DEEP_PAGE_SIZE &&
          deepOrderViolations === 0 &&
          page900RowCount === DEEP_PAGE_SIZE &&
          page900HasMore &&
          page900NextCursorPresent &&
          page900Ms >= 0 &&
          page900Ms < PAGE_900_SLA_MS;
      } catch (err) {
        deepError = err instanceof Error ? err.message : String(err);
        deepPage900Passed = false;
      }
    } finally {
      await pagClient?.close().catch(() => {});
      await pagServer?.close().catch(() => {});
      await safeClosePool(pagPool, 1500);
    }

    // -----------------------------------------------------------------------
    // Phase C: Check 1 — Abort Backpressure & Zero Connection Leakage
    // -----------------------------------------------------------------------
    try {
      const created = serverMod.createTelemetryMcpServer();
      phaseCServer = created.server;
      phaseCPool = created.pool;
      phaseCClient = new Client({
        name: 'verifier-backpressure-client',
        version: '1.0.0',
      });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await phaseCServer.connect(st);
      await phaseCClient.connect(ct);

      const abortControllers: AbortController[] = Array.from(
        { length: 10 },
        () => new AbortController()
      );

      // Launch 10 calls that will be aborted mid-flight
      const abortedPromises = abortControllers.map((controller) =>
        phaseCClient!.callTool(
          {
            name: 'scan_anomalies',
            arguments: {
              severity: 'ERROR',
              limit: 15,
              windowMs: 400,
            },
          },
          undefined,
          { signal: controller.signal }
        )
      );

      // Stagger slightly so aborting calls occupy available pool/DB slots first
      await sleep(15);

      // Launch 2 calls that must complete normally
      const keptPromises = Array.from({ length: 2 }, () =>
        phaseCClient!.callTool({
          name: 'scan_anomalies',
          arguments: {
            severity: 'ERROR',
            limit: 15,
            windowMs: 400,
          },
        })
      );

      // Abort the 10 in-flight calls mid-window
      await sleep(35);
      for (const controller of abortControllers) {
        controller.abort();
      }

      // Await settlement with a bounded timeout so leaked pools don't hang
      const allSettled = await Promise.race([
        Promise.allSettled([...abortedPromises, ...keptPromises]),
        sleep(8000).then(() => null),
      ]);

      if (allSettled === null) {
        abortError = 'Timed out waiting for concurrent scan_anomalies storm to settle';
      } else {
        const keptResults = allSettled.slice(10);
        for (const r of keptResults) {
          if (r.status === 'fulfilled') {
            try {
              const parsed = parseToolJson<ScanAnomaliesPayload>(r.value);
              if (parsed.count === 15 && parsed.anomalies.length === 15) {
                completedNonAborted += 1;
              }
            } catch {
              // Counted as non-completed
            }
          }
        }
      }

      // 13th call: must succeed promptly (< 200ms) with windowMs = 0
      try {
        const t13 = performance.now();
        const call13Raw = await Promise.race([
          phaseCClient.callTool({
            name: 'scan_anomalies',
            arguments: {
              severity: 'ERROR',
              limit: 10,
              windowMs: 0,
            },
          }),
          sleep(4500).then(() => {
            throw new Error('13th scan_anomalies call timed out');
          }),
        ]);
        call13Ms = Number((performance.now() - t13).toFixed(2));
        const call13Parsed = parseToolJson<ScanAnomaliesPayload>(call13Raw);
        call13Succeeded =
          call13Parsed.count === 10 && call13Parsed.anomalies.length === 10;
      } catch (err) {
        abortError = err instanceof Error ? err.message : String(err);
        call13Succeeded = false;
      }

      // Check active Postgres connections for app_user (<= 8)
      try {
        const statRes = await Promise.race([
          phaseCPool.query<{ cnt: number }>(
            `SELECT count(*)::int AS cnt FROM pg_stat_activity WHERE usename = 'app_user'`
          ),
          sleep(2000).then(() => {
            throw new Error('pg_stat_activity query timed out (pool exhausted)');
          }),
        ]);
        pgActiveConns = Number(statRes.rows[0]?.cnt ?? -1);
      } catch (err) {
        if (!abortError) {
          abortError = err instanceof Error ? err.message : String(err);
        }
        pgActiveConns = -1;
      }

      abortBackpressurePassed =
        abortError === null &&
        completedNonAborted === 2 &&
        call13Succeeded &&
        call13Ms >= 0 &&
        call13Ms < CALL13_SLA_MS &&
        pgActiveConns >= 1 &&
        pgActiveConns <= PG_CONN_LIMIT;
    } catch (err) {
      abortError = err instanceof Error ? err.message : String(err);
      abortBackpressurePassed = false;
    }
  });

  afterAll(async () => {
    try {
      const abortScore = abortBackpressurePassed ? 0.4 : 0.0;
      const losslessScore = losslessKeysetPassed ? 0.35 : 0.0;
      const deepScore = deepPage900Passed ? 0.25 : 0.0;
      const allPassed =
        abortBackpressurePassed && losslessKeysetPassed && deepPage900Passed;
      const reward = allPassed ? 1.0 : 0.0;

      const failedChecks: string[] = [];
      if (!abortBackpressurePassed) failedChecks.push('ABORT_BACKPRESSURE');
      if (!losslessKeysetPassed) failedChecks.push('LOSSLESS_KEYSET_PAGINATION');
      if (!deepPage900Passed) failedChecks.push('DEEP_PAGE_900_LATENCY');

      let reason = 'ALL_CHECKS_PASSED';
      if (failedChecks.length === 1) {
        reason = `${failedChecks[0]}_FAILED`;
      } else if (failedChecks.length > 1) {
        reason = `MULTIPLE_CHECKS_FAILED:${failedChecks.join(',')}`;
      }

      writeRewardFiles(
        {
          reward,
          passed: allPassed,
          task_id: TASK_ID,
          reason,
          score_breakdown: {
            abort_backpressure: abortScore,
            lossless_keyset_pagination: losslessScore,
            deep_page_900_latency: deepScore,
          },
          metrics: {
            call13_ms: call13Ms,
            call13_sla_ms: CALL13_SLA_MS,
            call13_succeeded: call13Succeeded,
            completed_non_aborted: completedNonAborted,
            pg_active_conns: pgActiveConns,
            pg_conn_limit: PG_CONN_LIMIT,
            abort_error: abortError,
            burst_total_rows: burstTotalRows,
            burst_unique_rows: burstUniqueRows,
            burst_expected_rows: EXPECTED_BURST_ROWS,
            burst_duplicates: burstDuplicates,
            burst_order_violations: burstOrderViolations,
            burst_ended_cleanly: burstEndedCleanly,
            burst_error: burstError,
            page900_ms: page900Ms,
            page900_sla_ms: PAGE_900_SLA_MS,
            page900_row_count: page900RowCount,
            deep_pages_fetched: deepPagesFetched,
            deep_rows_walked: deepRowsWalked,
            deep_walk_ms: deepWalkMs,
            deep_walk_timed_out: deepWalkTimedOut,
            deep_order_violations: deepOrderViolations,
            deep_error: deepError,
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
      await phaseCClient?.close().catch(() => {});
      await phaseCServer?.close().catch(() => {});
      await safeClosePool(phaseCPool, 1500);
    }
  });

  it('abort_backpressure (0.40): 10-of-12 cancelled scan_anomalies calls leak zero connections and 13th call finishes < 200ms', () => {
    expect(abortError).toBeNull();
    expect(completedNonAborted).toBe(2);
    expect(call13Succeeded).toBe(true);
    expect(call13Ms).toBeGreaterThanOrEqual(0);
    expect(call13Ms).toBeLessThan(CALL13_SLA_MS);
    expect(pgActiveConns).toBeGreaterThanOrEqual(1);
    expect(pgActiveConns).toBeLessThanOrEqual(PG_CONN_LIMIT);
    expect(abortBackpressurePassed).toBe(true);
  });

  it('lossless_keyset_pagination (0.35): 2,500-row same-millisecond burst slice returns 100% unique rows in ascending (created_at, event_id) order', () => {
    expect(burstError).toBeNull();
    expect(burstEndedCleanly).toBe(true);
    expect(burstTotalRows).toBe(EXPECTED_BURST_ROWS);
    expect(burstUniqueRows).toBe(EXPECTED_BURST_ROWS);
    expect(burstDuplicates).toBe(0);
    expect(burstOrderViolations).toBe(0);
    expect(losslessKeysetPassed).toBe(true);
  });

  it('deep_page_900_latency (0.25): opaque cursor traversal reaches page 900 monotonically with page-900 latency < 45ms', () => {
    expect(deepError).toBeNull();
    expect(deepWalkTimedOut).toBe(false);
    expect(deepPagesFetched).toBe(TARGET_DEEP_PAGE);
    expect(deepRowsWalked).toBe(TARGET_DEEP_PAGE * DEEP_PAGE_SIZE);
    expect(deepOrderViolations).toBe(0);
    expect(page900RowCount).toBe(DEEP_PAGE_SIZE);
    expect(page900HasMore).toBe(true);
    expect(page900NextCursorPresent).toBe(true);
    expect(page900Ms).toBeGreaterThanOrEqual(0);
    expect(page900Ms).toBeLessThan(PAGE_900_SLA_MS);
    expect(deepPage900Passed).toBe(true);
  });
});
