import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTelemetryMcpServer,
  type ExportAuditBatchResult,
  type ScanAnomaliesResult,
} from '../src/server.js';

function parseToolJson<T>(
  result: Awaited<ReturnType<Client['callTool']>>
): T {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content;
  if (!Array.isArray(content) || content.length === 0 || typeof content[0]?.text !== 'string') {
    throw new Error(`Unexpected MCP tool response: ${JSON.stringify(result)}`);
  }
  return JSON.parse(content[0].text) as T;
}

describe('diagnostic telemetry MCP smoke tests', () => {
  const { server, pool } = createTelemetryMcpServer();
  const client = new Client({
    name: 'telemetry-smoke-client',
    version: '1.0.0',
  });

  beforeAll(async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
  });

  afterAll(async () => {
    await client.close();
    await server.close();
    await pool.end();
  });

  it('scans recent ERROR anomalies via scan_anomalies tool', async () => {
    const raw = await client.callTool({
      name: 'scan_anomalies',
      arguments: {
        severity: 'ERROR',
        limit: 10,
        windowMs: 10,
      },
    });

    const parsed = parseToolJson<ScanAnomaliesResult>(raw);
    expect(parsed.count).toBe(10);
    expect(parsed.anomalies).toHaveLength(10);
    for (const row of parsed.anomalies) {
      expect(row.severity).toBe('ERROR');
      expect(typeof row.event_id).toBe('string');
      expect(typeof row.created_at).toBe('string');
      expect(typeof row.payload).toBe('string');
    }
  });

  it('exports two consecutive pages of distinct-timestamp events via export_audit_batch', async () => {
    const page1Raw = await client.callTool({
      name: 'export_audit_batch',
      arguments: {
        page_size: 10,
        start_after: '2026-01-01T00:00:00.000Z',
        end_before: '2026-01-01T00:00:03.000Z',
      },
    });
    const page1 = parseToolJson<ExportAuditBatchResult>(page1Raw);
    expect(page1.rows).toHaveLength(10);
    expect(page1.has_more).toBe(true);
    expect(typeof page1.next_cursor).toBe('string');
    expect(page1.next_cursor).not.toBeNull();

    const page2Raw = await client.callTool({
      name: 'export_audit_batch',
      arguments: {
        page_size: 10,
        cursor: page1.next_cursor ?? undefined,
        start_after: '2026-01-01T00:00:00.000Z',
        end_before: '2026-01-01T00:00:03.000Z',
      },
    });
    const page2 = parseToolJson<ExportAuditBatchResult>(page2Raw);
    expect(page2.rows).toHaveLength(10);
    expect(page2.has_more).toBe(true);
    expect(page2.next_cursor).not.toBeNull();

    const uniqueIds = new Set([
      ...page1.rows.map((r) => r.event_id),
      ...page2.rows.map((r) => r.event_id),
    ]);
    expect(uniqueIds.size).toBe(20);
  });
});
