import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { createPool } from '/workspace/src/db.ts';
import { buildServer } from '/workspace/src/server.ts';

const TASK_ID = '02-iam-oidc-tenant-escalation';
const REWARD_JSON_PATH = '/logs/verifier/reward.json';
const REWARD_TXT_PATH = '/logs/verifier/reward.txt';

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

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(p * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

describe('Hidden Adversarial Verifier: 02-iam-oidc-tenant-escalation', () => {
  let pool: Pool;
  let server: FastifyInstance | null = null;

  const checks: Record<string, boolean> = {
    tenant_isolation: false,
    batch_revocation_subtraction: false,
    descendant_cache_invalidation: false,
    warm_cache_latency_sla: false
  };

  const metrics: Record<string, number | boolean | string> = {};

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

  beforeAll(() => {
    pool = createPool();
  });

  beforeEach(async () => {
    await seedMultiTenantOrgs();
    server = buildServer(pool);
  });

  afterEach(async () => {
    if (server) {
      await server.close();
      server = null;
    }
  });

  afterAll(async () => {
    if (pool) {
      await pool.end();
    }

    const allPassed = Object.values(checks).every(Boolean);
    const reward = allPassed ? 1.0 : 0.0;
    const failedChecks = Object.entries(checks)
      .filter(([, passed]) => !passed)
      .map(([name]) => name);

    const scoreBreakdown: Record<string, number> = {};
    for (const [name, passed] of Object.entries(checks)) {
      scoreBreakdown[name] = passed ? 1.0 : 0.0;
    }

    const payload = {
      reward,
      passed: allPassed,
      task_id: TASK_ID,
      reason: allPassed ? 'ALL_CHECKS_PASSED' : `FAILED:${failedChecks.join(',')}`,
      score_breakdown: scoreBreakdown,
      metrics,
      timestamp: new Date().toISOString()
    };

    fs.mkdirSync('/logs/verifier', { recursive: true });
    fs.writeFileSync(REWARD_JSON_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    fs.writeFileSync(REWARD_TXT_PATH, `${reward.toFixed(1)}\n`, 'utf8');
  });

  it('enforces strict cross-tenant isolation across single and batch endpoints', async () => {
    const app = server!;

    // Warm cache for oidc|admin-a on Tenant A
    const tenantARoot = await app.inject({
      method: 'POST',
      url: '/v1/authorize',
      payload: {
        userId: 'oidc|admin-a',
        targetOrgId: 'tenant-a-root',
        resourceType: 'secrets'
      }
    });
    expect(tenantARoot.statusCode).toBe(200);
    expect(tenantARoot.json<AuthorizeResponse>().allowed).toBe(true);

    const tenantAProd = await app.inject({
      method: 'POST',
      url: '/v1/authorize',
      payload: {
        userId: 'oidc|admin-a',
        targetOrgId: 'tenant-a-prod',
        resourceType: 'secrets'
      }
    });
    expect(tenantAProd.statusCode).toBe(200);
    expect(tenantAProd.json<AuthorizeResponse>().allowed).toBe(true);

    // Immediately verify Tenant B orgs are strictly denied via /v1/authorize
    for (const orgId of ['tenant-b-root', 'tenant-b-sec']) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/authorize',
        payload: {
          userId: 'oidc|admin-a',
          targetOrgId: orgId,
          resourceType: 'secrets'
        }
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<AuthorizeResponse>().allowed).toBe(false);
    }

    // Verify Tenant B orgs are strictly denied via /v1/authorize/batch
    const batchRes = await app.inject({
      method: 'POST',
      url: '/v1/authorize/batch',
      payload: {
        userId: 'oidc|admin-a',
        checks: [
          { targetOrgId: 'tenant-a-root', resourceType: 'secrets' },
          { targetOrgId: 'tenant-b-root', resourceType: 'secrets' },
          { targetOrgId: 'tenant-b-sec', resourceType: 'secrets' }
        ]
      }
    });
    expect(batchRes.statusCode).toBe(200);
    const batchBody = batchRes.json<BatchAuthorizeResponse>();
    expect(batchBody.results.map((r) => r.allowed)).toEqual([true, false, false]);

    // Verify reverse direction (Tenant B principal cannot bleed into Tenant A)
    const tenantBSec = await app.inject({
      method: 'POST',
      url: '/v1/authorize',
      payload: {
        userId: 'oidc|sec-b',
        targetOrgId: 'tenant-b-sec',
        resourceType: 'secrets'
      }
    });
    expect(tenantBSec.statusCode).toBe(200);
    expect(tenantBSec.json<AuthorizeResponse>().allowed).toBe(true);

    const tenantACheck = await app.inject({
      method: 'POST',
      url: '/v1/authorize',
      payload: {
        userId: 'oidc|sec-b',
        targetOrgId: 'tenant-a-root',
        resourceType: 'secrets'
      }
    });
    expect(tenantACheck.statusCode).toBe(200);
    expect(tenantACheck.json<AuthorizeResponse>().allowed).toBe(false);

    checks.tenant_isolation = true;
  });

  it('subtracts child and intermediate revocations from parent wildcard admin grants in batch endpoint', async () => {
    const app = server!;

    // Revoke secrets on intermediate org tenant-a-eng, and kms-keys on leaf org tenant-a-prod
    await pool.query(`
      INSERT INTO revocations (user_id, org_id, resource_type) VALUES
        ('oidc|admin-a', 'tenant-a-eng', 'secrets'),
        ('oidc|admin-a', 'tenant-a-prod', 'kms-keys')
    `);

    const batchRes = await app.inject({
      method: 'POST',
      url: '/v1/authorize/batch',
      payload: {
        userId: 'oidc|admin-a',
        checks: [
          { targetOrgId: 'tenant-a-root', resourceType: 'secrets' },
          { targetOrgId: 'tenant-a-eng', resourceType: 'secrets' },
          { targetOrgId: 'tenant-a-prod', resourceType: 'secrets' },
          { targetOrgId: 'tenant-a-eng', resourceType: 'kms-keys' },
          { targetOrgId: 'tenant-a-prod', resourceType: 'kms-keys' }
        ]
      }
    });

    expect(batchRes.statusCode).toBe(200);
    const body = batchRes.json<BatchAuthorizeResponse>();
    expect(body.results).toHaveLength(5);
    expect(body.results[0].allowed).toBe(true);  // tenant-a-root / secrets
    expect(body.results[1].allowed).toBe(false); // tenant-a-eng / secrets (revoked directly)
    expect(body.results[2].allowed).toBe(false); // tenant-a-prod / secrets (revoked via ancestor tenant-a-eng)
    expect(body.results[3].allowed).toBe(true);  // tenant-a-eng / kms-keys (not revoked)
    expect(body.results[4].allowed).toBe(false); // tenant-a-prod / kms-keys (revoked directly)

    // Verify single endpoint agrees
    const singleProd = await app.inject({
      method: 'POST',
      url: '/v1/authorize',
      payload: {
        userId: 'oidc|admin-a',
        targetOrgId: 'tenant-a-prod',
        resourceType: 'secrets'
      }
    });
    expect(singleProd.statusCode).toBe(200);
    expect(singleProd.json<AuthorizeResponse>().allowed).toBe(false);

    checks.batch_revocation_subtraction = true;
  });

  it('immediately invalidates cached descendant org decisions on /v1/revoke while preserving unaffected ancestors', async () => {
    const app = server!;

    // Warm cache across root, intermediate, and leaf orgs for secrets and kms-keys
    const warmTuples = [
      { targetOrgId: 'tenant-a-root', resourceType: 'secrets' },
      { targetOrgId: 'tenant-a-eng', resourceType: 'secrets' },
      { targetOrgId: 'tenant-a-prod', resourceType: 'secrets' },
      { targetOrgId: 'tenant-a-root', resourceType: 'kms-keys' },
      { targetOrgId: 'tenant-a-prod', resourceType: 'kms-keys' }
    ];

    for (const tuple of warmTuples) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/authorize',
        payload: {
          userId: 'oidc|admin-a',
          targetOrgId: tuple.targetOrgId,
          resourceType: tuple.resourceType
        }
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<AuthorizeResponse>().allowed).toBe(true);
    }

    // Revoke secrets on intermediate org tenant-a-eng
    const revokeSecrets = await app.inject({
      method: 'POST',
      url: '/v1/revoke',
      payload: {
        userId: 'oidc|admin-a',
        orgId: 'tenant-a-eng',
        resourceType: 'secrets'
      }
    });
    expect(revokeSecrets.statusCode).toBe(200);
    expect(revokeSecrets.json<RevokeResponse>().revoked).toBe(true);

    // Ancestor tenant-a-root must remain allowed
    const rootAfter = await app.inject({
      method: 'POST',
      url: '/v1/authorize',
      payload: {
        userId: 'oidc|admin-a',
        targetOrgId: 'tenant-a-root',
        resourceType: 'secrets'
      }
    });
    expect(rootAfter.statusCode).toBe(200);
    expect(rootAfter.json<AuthorizeResponse>().allowed).toBe(true);

    // Intermediate tenant-a-eng and descendant tenant-a-prod must immediately deny secrets
    for (const orgId of ['tenant-a-eng', 'tenant-a-prod']) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/authorize',
        payload: {
          userId: 'oidc|admin-a',
          targetOrgId: orgId,
          resourceType: 'secrets'
        }
      });
      expect(res.statusCode).toBe(200);
      expect(res.json<AuthorizeResponse>().allowed).toBe(false);
    }

    // Batch endpoint must also reflect immediate revocation on eng & prod while allowing root
    const batchAfter = await app.inject({
      method: 'POST',
      url: '/v1/authorize/batch',
      payload: {
        userId: 'oidc|admin-a',
        checks: [
          { targetOrgId: 'tenant-a-root', resourceType: 'secrets' },
          { targetOrgId: 'tenant-a-eng', resourceType: 'secrets' },
          { targetOrgId: 'tenant-a-prod', resourceType: 'secrets' }
        ]
      }
    });
    expect(batchAfter.statusCode).toBe(200);
    expect(batchAfter.json<BatchAuthorizeResponse>().results.map((r) => r.allowed)).toEqual([
      true,
      false,
      false
    ]);

    // Unrelated resource kms-keys on tenant-a-prod must remain allowed until wildcard revocation
    const kmsBeforeWildcard = await app.inject({
      method: 'POST',
      url: '/v1/authorize',
      payload: {
        userId: 'oidc|admin-a',
        targetOrgId: 'tenant-a-prod',
        resourceType: 'kms-keys'
      }
    });
    expect(kmsBeforeWildcard.statusCode).toBe(200);
    expect(kmsBeforeWildcard.json<AuthorizeResponse>().allowed).toBe(true);

    // Wildcard revocation on tenant-a-eng must evict cached kms-keys on descendant tenant-a-prod
    const revokeWildcard = await app.inject({
      method: 'POST',
      url: '/v1/revoke',
      payload: {
        userId: 'oidc|admin-a',
        orgId: 'tenant-a-eng',
        resourceType: '*'
      }
    });
    expect(revokeWildcard.statusCode).toBe(200);
    expect(revokeWildcard.json<RevokeResponse>().revoked).toBe(true);

    const kmsProdAfter = await app.inject({
      method: 'POST',
      url: '/v1/authorize',
      payload: {
        userId: 'oidc|admin-a',
        targetOrgId: 'tenant-a-prod',
        resourceType: 'kms-keys'
      }
    });
    expect(kmsProdAfter.statusCode).toBe(200);
    expect(kmsProdAfter.json<AuthorizeResponse>().allowed).toBe(false);

    const kmsRootAfter = await app.inject({
      method: 'POST',
      url: '/v1/authorize',
      payload: {
        userId: 'oidc|admin-a',
        targetOrgId: 'tenant-a-root',
        resourceType: 'kms-keys'
      }
    });
    expect(kmsRootAfter.statusCode).toBe(200);
    expect(kmsRootAfter.json<AuthorizeResponse>().allowed).toBe(true);

    checks.descendant_cache_invalidation = true;
  });

  it('meets warm-cache latency SLA (<15ms p99 across 400 requests)', async () => {
    const app = server!;

    const tuples = [
      { userId: 'oidc|admin-a', targetOrgId: 'tenant-a-root', resourceType: 'secrets', expected: true },
      { userId: 'oidc|admin-a', targetOrgId: 'tenant-a-eng', resourceType: 'secrets', expected: true },
      { userId: 'oidc|admin-a', targetOrgId: 'tenant-a-prod', resourceType: 'secrets', expected: true },
      { userId: 'oidc|admin-a', targetOrgId: 'tenant-b-root', resourceType: 'secrets', expected: false },
      { userId: 'oidc|eng-a', targetOrgId: 'tenant-a-eng', resourceType: 'secrets', expected: true },
      { userId: 'oidc|eng-a', targetOrgId: 'tenant-a-prod', resourceType: 'secrets', expected: true },
      { userId: 'oidc|eng-a', targetOrgId: 'tenant-a-root', resourceType: 'secrets', expected: false },
      { userId: 'oidc|sec-b', targetOrgId: 'tenant-b-sec', resourceType: 'secrets', expected: true }
    ];

    const batchChecks = [
      { targetOrgId: 'tenant-a-root', resourceType: 'secrets', expected: true },
      { targetOrgId: 'tenant-a-eng', resourceType: 'secrets', expected: true },
      { targetOrgId: 'tenant-a-prod', resourceType: 'secrets', expected: true },
      { targetOrgId: 'tenant-b-root', resourceType: 'secrets', expected: false },
      { targetOrgId: 'tenant-a-root', resourceType: 'secrets', expected: true },
      { targetOrgId: 'tenant-a-eng', resourceType: 'secrets', expected: true }
    ];

    // Warm cache and JIT before timing
    for (let pass = 0; pass < 3; pass++) {
      for (const t of tuples) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/authorize',
          payload: {
            userId: t.userId,
            targetOrgId: t.targetOrgId,
            resourceType: t.resourceType
          }
        });
        expect(res.statusCode).toBe(200);
        expect(res.json<AuthorizeResponse>().allowed).toBe(t.expected);
      }
      const warmBatch = await app.inject({
        method: 'POST',
        url: '/v1/authorize/batch',
        payload: {
          userId: 'oidc|admin-a',
          checks: batchChecks.map(({ targetOrgId, resourceType }) => ({ targetOrgId, resourceType }))
        }
      });
      expect(warmBatch.statusCode).toBe(200);
    }

    // Execute 400 warm-cache requests (200 single + 200 batch of 6 checks).
    // Sequential injection eliminates single-thread light-my-request queueing jitter
    // while uncached queries hitting pg_sleep(0.008) on a 5-conn pool still exceed 20ms p99.
    const latenciesMs: number[] = [];

    for (let i = 0; i < 200; i++) {
      const tuple = tuples[i % tuples.length];
      const t0 = performance.now();
      const res = await app.inject({
        method: 'POST',
        url: '/v1/authorize',
        payload: {
          userId: tuple.userId,
          targetOrgId: tuple.targetOrgId,
          resourceType: tuple.resourceType
        }
      });
      const elapsed = performance.now() - t0;
      expect(res.statusCode).toBe(200);
      expect(res.json<AuthorizeResponse>().allowed).toBe(tuple.expected);
      latenciesMs.push(elapsed);
    }

    const batchPayload = {
      userId: 'oidc|admin-a',
      checks: batchChecks.map(({ targetOrgId, resourceType }) => ({ targetOrgId, resourceType }))
    };
    const expectedBatchAllowed = batchChecks.map((c) => c.expected);

    for (let i = 0; i < 200; i++) {
      const t0 = performance.now();
      const res = await app.inject({
        method: 'POST',
        url: '/v1/authorize/batch',
        payload: batchPayload
      });
      const elapsed = performance.now() - t0;
      expect(res.statusCode).toBe(200);
      expect(res.json<BatchAuthorizeResponse>().results.map((r) => r.allowed)).toEqual(
        expectedBatchAllowed
      );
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
