#!/usr/bin/env bash
set -euo pipefail

cat <<'EOF' > /workspace/src/server.ts
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { createPool } from './db.js';

export interface TelemetryEventRow {
  event_id: string;
  created_at: string;
  severity: string;
  payload: string;
}

export interface ScanAnomaliesResult {
  anomalies: TelemetryEventRow[];
  count: number;
}

export interface ExportAuditBatchResult {
  rows: TelemetryEventRow[];
  next_cursor: string | null;
  has_more: boolean;
}

interface KeysetCursor {
  c: string;
  id: string;
}

function encodeKeysetCursor(createdAt: string, eventId: string): string {
  const payload: KeysetCursor = { c: createdAt, id: eventId };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function decodeKeysetCursor(cursor: string): KeysetCursor {
  let parsed: { c?: unknown; id?: unknown };
  try {
    const raw = Buffer.from(cursor, 'base64').toString('utf8');
    parsed = JSON.parse(raw) as { c?: unknown; id?: unknown };
  } catch {
    throw new Error('Invalid pagination cursor');
  }
  if (
    typeof parsed.c !== 'string' ||
    parsed.c.length === 0 ||
    typeof parsed.id !== 'string' ||
    parsed.id.length === 0
  ) {
    throw new Error('Invalid pagination cursor');
  }
  return { c: parsed.c, id: parsed.id };
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new Error('Tool execution cancelled by client');
  }
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new Error('Tool execution cancelled by client'));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Tool execution cancelled by client'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function createTelemetryMcpServer(pool?: Pool): {
  server: McpServer;
  pool: Pool;
} {
  const dbPool = pool ?? createPool();
  const server = new McpServer({
    name: 'diagnostic-telemetry-mcp',
    version: '1.0.0',
  });

  server.registerTool(
    'scan_anomalies',
    {
      description: 'Scan recent diagnostic telemetry anomalies filtered by severity.',
      inputSchema: {
        severity: z.enum(['INFO', 'WARN', 'ERROR', 'CRITICAL']).optional(),
        limit: z.number().int().min(1).max(500).optional(),
        windowMs: z.number().int().min(0).max(5000).optional(),
      },
    },
    async (args, extra) => {
      const severity = args.severity ?? 'ERROR';
      const limit = args.limit ?? 20;
      const windowMs = args.windowMs ?? 200;

      throwIfAborted(extra.signal);
      await waitAbortable(windowMs, extra.signal);
      throwIfAborted(extra.signal);

      let dbClient: PoolClient | null = null;
      let released = false;
      const releaseOnce = (destroy = false) => {
        if (dbClient && !released) {
          released = true;
          dbClient.release(destroy);
        }
      };

      const onMidQueryAbort = () => {
        releaseOnce(true);
      };

      try {
        dbClient = await dbPool.connect();
        if (extra.signal.aborted) {
          throw new Error('Tool execution cancelled by client');
        }

        extra.signal.addEventListener('abort', onMidQueryAbort, { once: true });
        const res = await dbClient.query<TelemetryEventRow>(
          `SELECT
             system_events.event_id,
             to_char(system_events.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
             system_events.severity,
             system_events.payload
           FROM system_events
           WHERE system_events.severity = $1
           ORDER BY system_events.created_at DESC
           LIMIT $2`,
          [severity, limit]
        );

        throwIfAborted(extra.signal);

        const payload: ScanAnomaliesResult = {
          anomalies: res.rows,
          count: res.rows.length,
        };

        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(payload),
            },
          ],
        };
      } finally {
        extra.signal.removeEventListener('abort', onMidQueryAbort);
        releaseOnce(false);
      }
    }
  );

  server.registerTool(
    'export_audit_batch',
    {
      description: 'Export a deterministic batch of diagnostic system events.',
      inputSchema: {
        cursor: z.string().optional(),
        page_size: z.number().int().min(1).max(500).optional(),
        start_after: z.string().optional(),
        end_before: z.string().optional(),
      },
    },
    async (args, extra) => {
      throwIfAborted(extra.signal);

      const pageSize = args.page_size ?? 100;
      const conditions: string[] = [];
      const params: unknown[] = [];

      if (args.cursor) {
        const decoded = decodeKeysetCursor(args.cursor);
        params.push(decoded.c, decoded.id);
        conditions.push(
          `(system_events.created_at, system_events.event_id) > ($${params.length - 1}::timestamptz, $${params.length}::uuid)`
        );
      } else if (args.start_after) {
        params.push(args.start_after);
        conditions.push(`system_events.created_at > $${params.length}::timestamptz`);
      }

      if (args.end_before) {
        params.push(args.end_before);
        conditions.push(`system_events.created_at < $${params.length}::timestamptz`);
      }

      params.push(pageSize + 1);
      const whereClause =
        conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const res = await dbPool.query<TelemetryEventRow>(
        `SELECT
           system_events.event_id,
           to_char(system_events.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
           system_events.severity,
           system_events.payload
         FROM system_events
         ${whereClause}
         ORDER BY system_events.created_at ASC, system_events.event_id ASC
         LIMIT $${params.length}`,
        params
      );

      const hasMore = res.rows.length > pageSize;
      const pageRows = hasMore ? res.rows.slice(0, pageSize) : res.rows;
      const lastRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : null;
      const nextCursor =
        hasMore && lastRow
          ? encodeKeysetCursor(lastRow.created_at, lastRow.event_id)
          : null;

      const payload: ExportAuditBatchResult = {
        rows: pageRows,
        next_cursor: nextCursor,
        has_more: hasMore,
      };

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(payload),
          },
        ],
      };
    }
  );

  return { server, pool: dbPool };
}
EOF

tsc --noEmit
vitest run test/smoke.spec.ts
