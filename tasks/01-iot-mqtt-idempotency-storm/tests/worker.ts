import { pathToFileURL } from 'node:url';

interface PickEvent {
  eventId: string;
  storeId: string;
  deviceId: string;
  deviceSeq: number;
  pickedQtyDelta: number;
  reportedTempC: number;
}

interface IngestResult {
  eventId: string;
  applied: boolean;
}

type ParentMessage =
  | { type: 'batch'; batchId: string; events: PickEvent[] }
  | { type: 'shutdown' };

async function main(): Promise<void> {
  const dbMod = (await import(pathToFileURL('/workspace/src/db.ts').href)) as {
    createPool: () => { query: (sql: string) => Promise<unknown>; end: () => Promise<void> };
    closeDefaultPool?: () => Promise<void>;
  };

  const ingestorMod = (await import(
    pathToFileURL('/workspace/src/ingestor.ts').href
  )) as {
    ingestPickBatch: (events: PickEvent[], pool?: unknown) => Promise<IngestResult[]>;
  };

  const pool = dbMod.createPool();
  await pool.query('SELECT 1');

  const send = (payload: unknown): void => {
    if (typeof process.send === 'function') {
      process.send(payload);
    }
  };

  process.on('message', async (msg: ParentMessage) => {
    if (msg.type === 'batch') {
      try {
        const results = await ingestorMod.ingestPickBatch(msg.events, pool);
        let appliedCount = 0;
        for (const r of results) {
          if (r && r.applied === true) {
            appliedCount += 1;
          }
        }
        send({
          type: 'batch_done',
          batchId: msg.batchId,
          appliedCount,
          resultCount: results.length,
          error: null,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        send({
          type: 'batch_done',
          batchId: msg.batchId,
          appliedCount: 0,
          resultCount: 0,
          error: message,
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
      } catch {
        // ignore cleanup errors on shutdown
      }
      send({ type: 'bye' });
      process.exit(0);
    }
  });

  send({ type: 'ready' });
}

main().catch((err) => {
  const message = err instanceof Error ? err.stack || err.message : String(err);
  process.stderr.write(`[worker] fatal startup error: ${message}\n`);
  process.exit(1);
});
