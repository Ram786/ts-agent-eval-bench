import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TASK_ID = '03-mcp-pg-cursor-backpressure';
const AGENT_UID = 1001;
const AGENT_GID = 1001;
const REWARD_JSON_PATH = '/logs/verifier/reward.json';
const REWARD_TXT_PATH = '/logs/verifier/reward.txt';
const DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgresql://app_user:app_pass@127.0.0.1:5432/benchdb';

const CALL13_SLA_MS = 200;
const PG_CONN_LIMIT = 8;
const EXPECTED_BURST_ROWS = 2500;
const TARGET_DEEP_PAGE = 900;
const DEEP_PAGE_SIZE = 100;
const PAGE_900_SLA_MS = 45;
const DEEP_WALK_BUDGET_MS = 18000;

const SANITIZED_AGENT_ENV: Record<string, string> = {
  PATH: '/opt/shared-deps/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  NODE_PATH: '/opt/shared-deps/node_modules',
  DATABASE_URL,
  HOME: '/home/agent',
  USER: 'agent',
  TMPDIR: '/tmp',
};

// Minimal MCP stdio server bootstrapper run strictly as UID/GID 1001 via setpriv.
// The root verifier NEVER imports /workspace/src/*.
const MCP_SERVER_SHIM = `
import { pathToFileURL } from 'node:url';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

// Guard JSON-RPC stdout from accidental console.log noise in untrusted code
console.log = (...args) => process.stderr.write(args.join(' ') + '\\n');

async function main() {
  if (process.getuid() !== 1001 || process.getgid() !== 1001) {
    throw new Error('Expected UID/GID 1001, got ' + process.getuid() + ':' + process.getgid());
  }
  const { createTelemetryMcpServer } = await import(pathToFileURL('/workspace/src/server.ts').href);
  const { server, pool } = createTelemetryMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);

  const cleanup = async () => {
    try { await server.close(); } catch {}
    try { await pool.end(); } catch {}
    process.exit(0);
  };
  process.stdin.on('end', cleanup);
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
}

main().catch((err) => {
  process.stderr.write('[mcp-child] fatal startup error: ' + (err?.stack || err) + '\\n');
  process.exit(1);
});
`;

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function queryAppUserConnectionsAsPostgres(): number {
  const out = execFileSync(
    'setpriv',
    [
      '--reuid=postgres',
      '--regid=postgres',
      '--init-groups',
      'psql',
      '-d',
      'benchdb',
      '-tAc',
      "SELECT count(*)::int FROM pg_stat_activity WHERE usename = 'app_user'",
    ],
    { encoding: 'utf8', timeout: 5000 }
  );
  const parsed = Number(out.trim());
  if (Number.isNaN(parsed)) {
    throw new Error(`Unexpected pg_stat_activity output: "${out}"`);
  }
  return parsed;
}

async function connectUnprivilegedMcpClient(
  clientName: string
): Promise<{ client: Client; transport: StdioClientTransport }> {
  const transport = new StdioClientTransport({
    command: 'setpriv',
    args: [
      `--reuid=${AGENT_UID}`,
      `--regid=${AGENT_GID}`,
      '--clear-groups',
      '--',
      '/usr/local/bin/node',
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      MCP_SERVER_SHIM,
    ],
    cwd: '/workspace',
    env: SANITIZED_AGENT_ENV,
    stderr: 'pipe',
  });

  const client = new Client({ name: clientName, version: '1.0.0' });
  await Promise.race([
    client.connect(transport),
    sleep(8000).then(() => {
      throw new Error(`Timed out connecting MCP client (${clientName}) to UID-1001 stdio server`);
    }),
  ]);
  return { client, transport };
}

async function closeMcpClient(
  client: Client | null,
  transport: StdioClientTransport | null
): Promise<void> {
  await Promise.race([
    (async () => {
      if (client) await client.close().catch(() => {});
      if (transport) await transport.close().catch(() => {});
    })(),
    sleep(1500),
  ]);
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

function writeRewardFiles(payload: Record<string, unknown>, reward: number): void {
  fs.mkdirSync('/logs/verifier', { recursive: true });
  fs.writeFileSync(
    REWARD_JSON_PATH,
    JSON.stringify(payload, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(REWARD_TXT_PATH, `${reward.toFixed(1)}\n`, 'utf8');
}

describe('Zero-Trust Diagnostic Telemetry MCP Backpressure & Keyset Pagination Verifier', () => {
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

  let phaseCClient: Client | null = null;
  let phaseCTransport: StdioClientTransport | null = null;
  let rewardWritten = false;

  beforeAll(async () => {
    // -----------------------------------------------------------------------
    // Phase A & B: Pagination correctness (Check 2) and deep page 900 (Check 3)
    // Run against an isolated UID-1001 MCP stdio server child process.
    // -----------------------------------------------------------------------
    let pagClient: Client | null = null;
    let pagTransport: StdioClientTransport | null = null;

    try {
      const conn = await connectUnprivilegedMcpClient('verifier-pagination-client');
      pagClient = conn.client;
      pagTransport = conn.transport;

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
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      burstError = burstError ?? msg;
      deepError = deepError ?? msg;
      losslessKeysetPassed = false;
      deepPage900Passed = false;
    } finally {
      await closeMcpClient(pagClient, pagTransport);
      // Allow Postgres to close idle backend sessions before Phase C
      await sleep(100);
    }

    // -----------------------------------------------------------------------
    // Phase C: Check 1 — Abort Backpressure & Zero Connection Leakage
    // -----------------------------------------------------------------------
    try {
      const conn = await connectUnprivilegedMcpClient('verifier-backpressure-client');
      phaseCClient = conn.client;
      phaseCTransport = conn.transport;

      const abortControllers: AbortController[] = Array.from(
        { length: 10 },
        () => new AbortController()
      );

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

      await sleep(15);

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

      await sleep(35);
      for (const controller of abortControllers) {
        controller.abort();
      }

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

      try {
        pgActiveConns = queryAppUserConnectionsAsPostgres();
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
            server_uid: AGENT_UID,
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
      await closeMcpClient(phaseCClient, phaseCTransport);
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
