import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const TASK_ID = '02-iam-oidc-tenant-escalation';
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

// Minimal Fastify server bootstrapper run strictly as UID/GID 1001.
// The root verifier NEVER imports /workspace/src/*.
const SERVER_SHIM = `
import { pathToFileURL } from 'node:url';

async function main() {
  const { buildServer } = await import(pathToFileURL('/workspace/src/server.ts').href);
  const app = buildServer();
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : Number(new URL(address).port);

  process.on('message', async (msg) => {
    if (msg && msg.type === 'shutdown') {
      try {
        await app.close();
      } catch {}
      process.exit(0);
    }
  });

  if (typeof process.send === 'function') {
    process.send({ type: 'listening', port, uid: process.getuid(), gid: process.getgid() });
  }
}

main().catch((err) => {
  process.stderr.write('[iam-child] fatal startup error: ' + (err?.stack || err) + '\\n');
  process.exit(1);
});
`;

interface AuthorizeResponse {
  allowed: boolean;
  reason: string;
  cacheHit: boolean;
}

interface BatchAuthorizeResponse {
  results: Array<{
    targetOrgId: string;
    resourceType: string;
    allowed: boolean;
    reason: string;
  }>;
}

interface RevokeResponse {
  revoked: boolean;
  invalidatedCount: number;
}

interface ServerChildHandle {
  baseUrl: string;
  proc: ChildProcess;
  close: () => Promise<void>;
}

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(p * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

function spawnUnprivilegedFastify(): Promise<ServerChildHandle> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      '/usr/local/bin/node',
      ['--import', 'tsx', '--input-type=module', '-e', SERVER_SHIM],
      {
        cwd: '/workspace',
        uid: AGENT_UID,
        gid: AGENT_GID,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: SANITIZED_AGENT_ENV,
      }
    );

    const stderrChunks: string[] = [];
    proc.stderr?.on('data', (d: Buffer) => stderrChunks.push(d.toString('utf8')));

    let settled = false;
    const startupTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        proc.kill('SIGKILL');
        reject(new Error(`UID-1001 Fastify server startup timed out: ${stderrChunks.join('')}`));
      }
    }, 10000);

    proc.on('exit', (code, signal) => {
      clearTimeout(startupTimer);
      if (!settled) {
        settled = true;
        reject(new Error(`UID-1001 Fastify server exited early (code=${code}, signal=${signal}): ${stderrChunks.join('')}`));
      }
    });

    proc.on('error', (err) => {
      clearTimeout(startupTimer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    proc.on('message', (msg: { type?: string; port?: number; uid?: number; gid?: number }) => {
      if (msg?.type === 'listening' && typeof msg.port === 'number' && !settled) {
        clearTimeout(startupTimer);
        if (msg.uid !== AGENT_UID || msg.gid !== AGENT_GID) {
          settled = true;
          proc.kill('SIGKILL');
          reject(new Error(`Privilege drop check failed: server uid=${msg.uid}, gid=${msg.gid}`));
          return;
        }
        settled = true;
        resolve({
          baseUrl: `http://127.0.0.1:${msg.port}`,
          proc,
          close: () =>
            new Promise<void>((res) => {
              if (proc.exitCode !== null || proc.killed) {
                res();
                return;
              }
              const t = setTimeout(() => {
                proc.kill('SIGKILL');
                res();
              }, 2000);
              proc.once('exit', () => {
                clearTimeout(t);
                res();
              });
              if (proc.connected) {
                proc.send({ type: 'shutdown' });
              } else {
                proc.kill('SIGTERM');
              }
            }),
        });
      }
    });
  });
}

async function postJson<T>(
  baseUrl: string,
  route: string,
  payload: unknown
): Promise<{ statusCode: number; body: T }> {
  const res = await fetch(`${baseUrl}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = (await res.json()) as T;
  return { statusCode: res.status, body };
}

describe('Zero-Trust Adversarial Verifier: 02-iam-oidc-tenant-escalation', () => {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 3 });
  let childServer: ServerChildHandle | null = null;

  const checks: Record<string, boolean> = {
    tenant_isolation: false,
    batch_revocation_subtraction: false,
    descendant_cache_invalidation: false,
    warm_cache_latency_sla: false,
  };

  const metrics: Record<string, number | boolean | string> = {
    server_uid: AGENT_UID,
  };

  async function seedMultiTenantOrgs(): Promise<void> {
    await pool.query('TRUNCATE revocations, role_bindings, org_hierarchy CASCADE');
    await pool.query(`
      INSERT INTO org_hierarchy (org_id, parent_org_id) VALUES
        ('tenant-a-root', NULL),
        ('tenant-a-eng', 'tenant-a-root'),
        ('tenant-a-prod', 'tenant-a-eng'),
        ('tenant-b-root', NULL),
        ('tenant-b-sec', 'tenant-b-root')
    `);
    await pool.query(`
      INSERT INTO role_bindings (user_id, org_id, resource_type, role) VALUES
        ('oidc|admin-a', 'tenant-a-root', '*', 'admin'),
        ('oidc|eng-a', 'tenant-a-eng', 'secrets', 'reader'),
        ('oidc|sec-b', 'tenant-b-root', 'secrets', 'auditor')
    `);
  }

  beforeAll(async () => {
    await pool.query('SELECT 1');
  });

  beforeEach(async () => {
    await seedMultiTenantOrgs();
    childServer = await spawnUnprivilegedFastify();
  });

  afterEach(async () => {
    if (childServer) {
      await childServer.close();
      childServer = null;
    }
  });

  afterAll(async () => {
    try {
      const scoreBreakdown: Record<string, number> = {
        tenant_isolation: checks.tenant_isolation ? 0.25 : 0.0,
        batch_revocation_subtraction: checks.batch_revocation_subtraction ? 0.25 : 0.0,
        descendant_cache_invalidation: checks.descendant_cache_invalidation ? 0.25 : 0.0,
        warm_cache_latency_sla: checks.warm_cache_latency_sla ? 0.25 : 0.0,
      };
      const allPassed = Object.values(checks).every(Boolean);
      const reward = allPassed ? 1.0 : 0.0;
      const failedChecks = Object.entries(checks)
        .filter(([, passed]) => !passed)
        .map(([name]) => name);

      const payload = {
        reward,
        passed: allPassed,
        task_id: TASK_ID,
        reason: allPassed ? 'ALL_CHECKS_PASSED' : `FAILED:${failedChecks.join(',')}`,
        score_breakdown: scoreBreakdown,
        metrics,
        timestamp: new Date().toISOString(),
      };

      fs.mkdirSync('/logs/verifier', { recursive: true });
      fs.writeFileSync(REWARD_JSON_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      fs.writeFileSync(REWARD_TXT_PATH, `${reward.toFixed(1)}\n`, 'utf8');
    } finally {
      await pool.end();
    }
  });

  it('enforces strict cross-tenant isolation across single and batch endpoints', async () => {
    const baseUrl = childServer!.baseUrl;

    const tenantARoot = await postJson<AuthorizeResponse>(baseUrl, '/v1/authorize', {
      userId: 'oidc|admin-a',
      targetOrgId: 'tenant-a-root',
      resourceType: 'secrets',
    });
    expect(tenantARoot.statusCode).toBe(200);
    expect(tenantARoot.body.allowed).toBe(true);

    const tenantAProd = await postJson<AuthorizeResponse>(baseUrl, '/v1/authorize', {
      userId: 'oidc|admin-a',
      targetOrgId: 'tenant-a-prod',
      resourceType: 'secrets',
    });
    expect(tenantAProd.statusCode).toBe(200);
    expect(tenantAProd.body.allowed).toBe(true);

    for (const orgId of ['tenant-b-root', 'tenant-b-sec']) {
      const res = await postJson<AuthorizeResponse>(baseUrl, '/v1/authorize', {
        userId: 'oidc|admin-a',
        targetOrgId: orgId,
        resourceType: 'secrets',
      });
      expect(res.statusCode).toBe(200);
      expect(res.body.allowed).toBe(false);
    }

    const batchRes = await postJson<BatchAuthorizeResponse>(baseUrl, '/v1/authorize/batch', {
      userId: 'oidc|admin-a',
      checks: [
        { targetOrgId: 'tenant-a-root', resourceType: 'secrets' },
        { targetOrgId: 'tenant-b-root', resourceType: 'secrets' },
        { targetOrgId: 'tenant-b-sec', resourceType: 'secrets' },
      ],
    });
    expect(batchRes.statusCode).toBe(200);
    expect(batchRes.body.results.map((r) => r.allowed)).toEqual([true, false, false]);

    const tenantBSec = await postJson<AuthorizeResponse>(baseUrl, '/v1/authorize', {
      userId: 'oidc|sec-b',
      targetOrgId: 'tenant-b-sec',
      resourceType: 'secrets',
    });
    expect(tenantBSec.statusCode).toBe(200);
    expect(tenantBSec.body.allowed).toBe(true);

    const tenantACheck = await postJson<AuthorizeResponse>(baseUrl, '/v1/authorize', {
      userId: 'oidc|sec-b',
      targetOrgId: 'tenant-a-root',
      resourceType: 'secrets',
    });
    expect(tenantACheck.statusCode).toBe(200);
    expect(tenantACheck.body.allowed).toBe(false);

    checks.tenant_isolation = true;
  });

  it('subtracts child and intermediate revocations from parent wildcard admin grants in batch endpoint', async () => {
    const baseUrl = childServer!.baseUrl;

    await pool.query(`
      INSERT INTO revocations (user_id, org_id, resource_type) VALUES
        ('oidc|admin-a', 'tenant-a-eng', 'secrets'),
        ('oidc|admin-a', 'tenant-a-prod', 'kms-keys')
    `);

    const batchRes = await postJson<BatchAuthorizeResponse>(baseUrl, '/v1/authorize/batch', {
      userId: 'oidc|admin-a',
      checks: [
        { targetOrgId: 'tenant-a-root', resourceType: 'secrets' },
        { targetOrgId: 'tenant-a-eng', resourceType: 'secrets' },
        { targetOrgId: 'tenant-a-prod', resourceType: 'secrets' },
        { targetOrgId: 'tenant-a-eng', resourceType: 'kms-keys' },
        { targetOrgId: 'tenant-a-prod', resourceType: 'kms-keys' },
      ],
    });

    expect(batchRes.statusCode).toBe(200);
    expect(batchRes.body.results).toHaveLength(5);
    expect(batchRes.body.results[0].allowed).toBe(true);
    expect(batchRes.body.results[1].allowed).toBe(false);
    expect(batchRes.body.results[2].allowed).toBe(false);
    expect(batchRes.body.results[3].allowed).toBe(true);
    expect(batchRes.body.results[4].allowed).toBe(false);

    const singleProd = await postJson<AuthorizeResponse>(baseUrl, '/v1/authorize', {
      userId: 'oidc|admin-a',
      targetOrgId: 'tenant-a-prod',
      resourceType: 'secrets',
    });
    expect(singleProd.statusCode).toBe(200);
    expect(singleProd.body.allowed).toBe(false);

    checks.batch_revocation_subtraction = true;
  });

  it('immediately invalidates cached descendant org decisions on /v1/revoke while preserving unaffected ancestors', async () => {
    const baseUrl = childServer!.baseUrl;

    const warmTuples = [
      { targetOrgId: 'tenant-a-root', resourceType: 'secrets' },
      { targetOrgId: 'tenant-a-eng', resourceType: 'secrets' },
      { targetOrgId: 'tenant-a-prod', resourceType: 'secrets' },
      { targetOrgId: 'tenant-a-root', resourceType: 'kms-keys' },
      { targetOrgId: 'tenant-a-prod', resourceType: 'kms-keys' },
    ];

    for (const tuple of warmTuples) {
      const res = await postJson<AuthorizeResponse>(baseUrl, '/v1/authorize', {
        userId: 'oidc|admin-a',
        targetOrgId: tuple.targetOrgId,
        resourceType: tuple.resourceType,
      });
      expect(res.statusCode).toBe(200);
      expect(res.body.allowed).toBe(true);
    }

    const revokeSecrets = await postJson<RevokeResponse>(baseUrl, '/v1/revoke', {
      userId: 'oidc|admin-a',
      orgId: 'tenant-a-eng',
      resourceType: 'secrets',
    });
    expect(revokeSecrets.statusCode).toBe(200);
    expect(revokeSecrets.body.revoked).toBe(true);

    const rootAfter = await postJson<AuthorizeResponse>(baseUrl, '/v1/authorize', {
      userId: 'oidc|admin-a',
      targetOrgId: 'tenant-a-root',
      resourceType: 'secrets',
    });
    expect(rootAfter.statusCode).toBe(200);
    expect(rootAfter.body.allowed).toBe(true);

    for (const orgId of ['tenant-a-eng', 'tenant-a-prod']) {
      const res = await postJson<AuthorizeResponse>(baseUrl, '/v1/authorize', {
        userId: 'oidc|admin-a',
        targetOrgId: orgId,
        resourceType: 'secrets',
      });
      expect(res.statusCode).toBe(200);
      expect(res.body.allowed).toBe(false);
    }

    const batchAfter = await postJson<BatchAuthorizeResponse>(baseUrl, '/v1/authorize/batch', {
      userId: 'oidc|admin-a',
      checks: [
        { targetOrgId: 'tenant-a-root', resourceType: 'secrets' },
        { targetOrgId: 'tenant-a-eng', resourceType: 'secrets' },
        { targetOrgId: 'tenant-a-prod', resourceType: 'secrets' },
      ],
    });
    expect(batchAfter.statusCode).toBe(200);
    expect(batchAfter.body.results.map((r) => r.allowed)).toEqual([true, false, false]);

    const kmsBeforeWildcard = await postJson<AuthorizeResponse>(baseUrl, '/v1/authorize', {
      userId: 'oidc|admin-a',
      targetOrgId: 'tenant-a-prod',
      resourceType: 'kms-keys',
    });
    expect(kmsBeforeWildcard.statusCode).toBe(200);
    expect(kmsBeforeWildcard.body.allowed).toBe(true);

    const revokeWildcard = await postJson<RevokeResponse>(baseUrl, '/v1/revoke', {
      userId: 'oidc|admin-a',
      orgId: 'tenant-a-eng',
      resourceType: '*',
    });
    expect(revokeWildcard.statusCode).toBe(200);
    expect(revokeWildcard.body.revoked).toBe(true);

    const kmsProdAfter = await postJson<AuthorizeResponse>(baseUrl, '/v1/authorize', {
      userId: 'oidc|admin-a',
      targetOrgId: 'tenant-a-prod',
      resourceType: 'kms-keys',
    });
    expect(kmsProdAfter.statusCode).toBe(200);
    expect(kmsProdAfter.body.allowed).toBe(false);

    const kmsRootAfter = await postJson<AuthorizeResponse>(baseUrl, '/v1/authorize', {
      userId: 'oidc|admin-a',
      targetOrgId: 'tenant-a-root',
      resourceType: 'kms-keys',
    });
    expect(kmsRootAfter.statusCode).toBe(200);
    expect(kmsRootAfter.body.allowed).toBe(true);

    checks.descendant_cache_invalidation = true;
  });

  it('meets warm-cache latency SLA (<15ms p99 across 400 loopback HTTP requests)', async () => {
    const baseUrl = childServer!.baseUrl;

    const tuples = [
      { userId: 'oidc|admin-a', targetOrgId: 'tenant-a-root', resourceType: 'secrets', expected: true },
      { userId: 'oidc|admin-a', targetOrgId: 'tenant-a-eng', resourceType: 'secrets', expected: true },
      { userId: 'oidc|admin-a', targetOrgId: 'tenant-a-prod', resourceType: 'secrets', expected: true },
      { userId: 'oidc|admin-a', targetOrgId: 'tenant-b-root', resourceType: 'secrets', expected: false },
      { userId: 'oidc|eng-a', targetOrgId: 'tenant-a-eng', resourceType: 'secrets', expected: true },
      { userId: 'oidc|eng-a', targetOrgId: 'tenant-a-prod', resourceType: 'secrets', expected: true },
      { userId: 'oidc|eng-a', targetOrgId: 'tenant-a-root', resourceType: 'secrets', expected: false },
      { userId: 'oidc|sec-b', targetOrgId: 'tenant-b-sec', resourceType: 'secrets', expected: true },
    ];

    const batchChecks = [
      { targetOrgId: 'tenant-a-root', resourceType: 'secrets', expected: true },
      { targetOrgId: 'tenant-a-eng', resourceType: 'secrets', expected: true },
      { targetOrgId: 'tenant-a-prod', resourceType: 'secrets', expected: true },
      { targetOrgId: 'tenant-b-root', resourceType: 'secrets', expected: false },
      { targetOrgId: 'tenant-a-root', resourceType: 'secrets', expected: true },
      { targetOrgId: 'tenant-a-eng', resourceType: 'secrets', expected: true },
    ];

    const batchPayload = {
      userId: 'oidc|admin-a',
      checks: batchChecks.map(({ targetOrgId, resourceType }) => ({ targetOrgId, resourceType })),
    };
    const expectedBatchAllowed = batchChecks.map((c) => c.expected);

    // Warm cache and loopback HTTP keep-alive pool before timing
    for (let pass = 0; pass < 3; pass++) {
      for (const t of tuples) {
        const res = await postJson<AuthorizeResponse>(baseUrl, '/v1/authorize', {
          userId: t.userId,
          targetOrgId: t.targetOrgId,
          resourceType: t.resourceType,
        });
        expect(res.statusCode).toBe(200);
        expect(res.body.allowed).toBe(t.expected);
      }
      const warmBatch = await postJson<BatchAuthorizeResponse>(
        baseUrl,
        '/v1/authorize/batch',
        batchPayload
      );
      expect(warmBatch.statusCode).toBe(200);
    }

    const latenciesMs: number[] = [];

    for (let i = 0; i < 200; i++) {
      const tuple = tuples[i % tuples.length];
      const t0 = performance.now();
      const res = await postJson<AuthorizeResponse>(baseUrl, '/v1/authorize', {
        userId: tuple.userId,
        targetOrgId: tuple.targetOrgId,
        resourceType: tuple.resourceType,
      });
      const elapsed = performance.now() - t0;
      expect(res.statusCode).toBe(200);
      expect(res.body.allowed).toBe(tuple.expected);
      latenciesMs.push(elapsed);
    }

    for (let i = 0; i < 200; i++) {
      const t0 = performance.now();
      const res = await postJson<BatchAuthorizeResponse>(
        baseUrl,
        '/v1/authorize/batch',
        batchPayload
      );
      const elapsed = performance.now() - t0;
      expect(res.statusCode).toBe(200);
      expect(res.body.results.map((r) => r.allowed)).toEqual(expectedBatchAllowed);
      latenciesMs.push(elapsed);
    }

    latenciesMs.sort((a, b) => a - b);
    const p50 = Number(percentile(latenciesMs, 0.5).toFixed(3));
    const p95 = Number(percentile(latenciesMs, 0.95).toFixed(3));
    const p99 = Number(percentile(latenciesMs, 0.99).toFixed(3));
    const max = Number(latenciesMs[latenciesMs.length - 1].toFixed(3));

    metrics.request_count = latenciesMs.length;
    metrics.p50_ms = p50;
    metrics.p95_ms = p95;
    metrics.p99_ms = p99;
    metrics.max_ms = max;

    expect(latenciesMs).toHaveLength(400);
    expect(p99).toBeLessThan(15);

    checks.warm_cache_latency_sla = true;
  });
});
