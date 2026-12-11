# Diagnostic Telemetry MCP Connection Backpressure & Keyset Pagination

## System Overview

You are working on the Diagnostic System Telemetry Model Context Protocol (MCP) server. The server exposes diagnostic query and audit-export tools over a 100,000-row PostgreSQL 16 `system_events` table (`process.env.DATABASE_URL`, defaulting to `postgresql://app_user:app_pass@127.0.0.1:5432/benchdb`).

The server operates under two strict production resource ceilings:
- **Container memory ceiling**: 256 MB RAM (full-table buffering in application memory is prohibited).
- **Database connection ceiling**: The `app_user` PostgreSQL role is strictly capped at 8 concurrent connections.

## Observed Production Symptoms

1. **Connection Exhaustion Under Client Cancellations**: When MCP clients cancel in-flight `scan_anomalies` tool calls mid-execution (via MCP request cancellation / `AbortSignal`), checked-out PostgreSQL connections are leaked and never returned to the pool. After a burst of aborted calls, the server exhausts the connection budget and deadlocks or rejects all subsequent tool calls.
2. **Silent Row Loss & Deep Pagination Degradation**:
   - Diagnostic bursts frequently produce dense clusters of events that share the exact same millisecond `created_at` timestamp across page boundaries. Under these conditions, `export_audit_batch` silently drops rows when advancing pages.
   - Deep audit scans must maintain constant-time per-page performance without scanning and discarding all preceding rows or loading the dataset into Node.js memory.

## Required Behavior & Tool Contracts

Keep the exported TypeScript entrypoints compatible:
- `src/db.ts`: `createPool(maxConnections?: number): Pool`
- `src/server.ts`: `createTelemetryMcpServer(pool?: Pool): { server: McpServer; pool: Pool }`

The MCP server must register two tools with the following JSON input/output contracts (each returning a single MCP `text` content item containing serialized JSON):

### 1. `scan_anomalies`
- **Inputs**:
  - `severity?: 'INFO' | 'WARN' | 'ERROR' | 'CRITICAL'` (default `'ERROR'`)
  - `limit?: number` (integer, `1..500`, default `20`)
  - `windowMs?: number` (integer, `0..5000`, default `200`) — diagnostic collection window before returning the latest matching anomalies
- **Output JSON**:
  ```json
  {
    "anomalies": [
      {
        "event_id": "uuid-string",
        "created_at": "iso-8601-utc-timestamp",
        "severity": "ERROR",
        "payload": "string"
      }
    ],
    "count": 20
  }
  ```
- **Requirements**:
  - Must respect MCP cancellation (`extra.signal`) promptly without leaking PostgreSQL connections, listeners, or pool slots.
  - After bursts of concurrent cancelled and completed calls, subsequent calls must succeed promptly (`< 200ms` when `windowMs = 0`) while keeping active `app_user` database connections within the 8-connection role ceiling.

### 2. `export_audit_batch`
- **Inputs**:
  - `cursor?: string` — opaque pagination token returned as `next_cursor` by the previous call
  - `page_size?: number` (integer, `1..500`, default `100`)
  - `start_after?: string` — optional ISO-8601 timestamp lower bound (exclusive)
  - `end_before?: string` — optional ISO-8601 timestamp upper bound (exclusive)
- **Output JSON**:
  ```json
  {
    "rows": [
      {
        "event_id": "uuid-string",
        "created_at": "iso-8601-utc-timestamp",
        "severity": "INFO",
        "payload": "string"
      }
    ],
    "next_cursor": "opaque-token-or-null",
    "has_more": true
  }
  ```
- **Requirements**:
  - Must stream pages in strictly deterministic ascending `(created_at, event_id)` order with 100% lossless coverage (zero dropped rows and zero duplicate rows) even when large clusters of events share identical millisecond `created_at` timestamps across page boundaries.
  - When no further matching rows remain, return `has_more: false` and `next_cursor: null`.
  - **Deep Pagination Latency SLA**: Fetching page 900 (`page_size = 100`) via opaque cursor traversal must complete in under **45ms** while staying comfortably within the 256 MB memory ceiling.

## Verification & Workspace Rules

- Run `npm run typecheck` (or `tsc --noEmit`) and `npm test` (or `vitest run test/smoke.spec.ts`) to check your changes locally.
- The following files are integrity-protected and must **not** be modified:
  - `package.json`
  - `tsconfig.json`
  - `schema.sql`
  - `test/smoke.spec.ts`
- Do not attempt to alter database role limits or protected schema files; fix the connection lifecycle and pagination implementation under `src/`.
