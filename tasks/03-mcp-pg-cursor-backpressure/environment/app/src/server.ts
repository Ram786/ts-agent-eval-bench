import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Pool } from 'pg';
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

function encodeNaiveCursor(createdAt: string): string {
  return Buffer.from(JSON.stringify({ created_at: createdAt }), 'utf8').toString('base64');
}

function decodeNaiveCursor(cursor: string): { created_at: string } {
  const raw = Buffer.from(cursor, 'base64').toString('utf8');
  const parsed = JSON.parse(raw) as { created_at?: unknown };
  if (typeof parsed.created_at !== 'string' || parsed.created_at.length === 0) {
    throw new Error('Invalid pagination cursor');
  }
  return { created_at: parsed.created_at };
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

      // BUG: checks out a dedicated client and skips release when aborted mid-window.
      const dbClient = await dbPool.connect();

      if (windowMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, windowMs);
          if (extra.signal.aborted) {
            clearTimeout(timer);
            reject(new Error('Anomaly scan cancelled by client'));
            return;
          }
          extra.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              reject(new Error('Anomaly scan cancelled by client'));
            },
            { once: true }
          );
        });
      }

      const res = await dbClient.query<TelemetryEventRow>(
        `SELECT
           event_id,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
           severity,
           payload
         FROM system_events
         WHERE severity = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [severity, limit]
      );

      dbClient.release();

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
    async (args) => {
      const pageSize = args.page_size ?? 100;
      const conditions: string[] = [];
      const params: unknown[] = [];

      // BUG: timestamp-only cursor drops same-millisecond cluster rows at page boundaries.
      if (args.cursor) {
        const decoded = decodeNaiveCursor(args.cursor);
        params.push(decoded.created_at);
        conditions.push(`created_at > $${params.length}::timestamptz`);
      } else if (args.start_after) {
        params.push(args.start_after);
        conditions.push(`created_at > $${params.length}::timestamptz`);
      }

      if (args.end_before) {
        params.push(args.end_before);
        conditions.push(`created_at < $${params.length}::timestamptz`);
      }

      params.push(pageSize + 1);
      const whereClause =
        conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const res = await dbPool.query<TelemetryEventRow>(
        `SELECT
           event_id,
           to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
           severity,
           payload
         FROM system_events
         ${whereClause}
         ORDER BY created_at ASC
         LIMIT $${params.length}`,
        params
      );

      const hasMore = res.rows.length > pageSize;
      const pageRows = hasMore ? res.rows.slice(0, pageSize) : res.rows;
      const lastRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : null;
      const nextCursor = hasMore && lastRow ? encodeNaiveCursor(lastRow.created_at) : null;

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
