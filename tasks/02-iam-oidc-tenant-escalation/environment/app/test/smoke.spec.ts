import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { createPool } from '../src/db.js';
import { buildServer } from '../src/server.js';

describe('IAM OIDC Gateway Smoke Tests', () => {
  let pool: Pool;
  let server: FastifyInstance;

  beforeAll(() => {
    pool = createPool();
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE revocations, role_bindings, org_hierarchy CASCADE');
    await pool.query(`
      INSERT INTO org_hierarchy (org_id, parent_org_id) VALUES
        ('org-root', NULL),
        ('org-platform', 'org-root'),
        ('org-compute', 'org-platform')
    `);
    await pool.query(`
      INSERT INTO role_bindings (user_id, org_id, resource_type, role) VALUES
        ('oidc|alice', 'org-root', 'secrets', 'admin'),
        ('oidc|bob', 'org-platform', 'deployments', 'operator')
    `);
    server = buildServer(pool);
  });

  afterEach(async () => {
    if (server) {
      await server.close();
    }
  });

  it('allows an authorized principal on org-root', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/v1/authorize',
      payload: {
        userId: 'oidc|alice',
        targetOrgId: 'org-root',
        resourceType: 'secrets'
      }
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<{ allowed: boolean; reason: string; cacheHit: boolean }>();
    expect(body.allowed).toBe(true);
    expect(body.cacheHit).toBe(false);
  });

  it('denies a principal with no matching role binding on org-root', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/v1/authorize',
      payload: {
        userId: 'oidc|charlie',
        targetOrgId: 'org-root',
        resourceType: 'secrets'
      }
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<{ allowed: boolean; reason: string; cacheHit: boolean }>();
    expect(body.allowed).toBe(false);
  });

  it('authorizes batch checks for valid inherited grants without revocations', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/v1/authorize/batch',
      payload: {
        userId: 'oidc|alice',
        checks: [
          { targetOrgId: 'org-root', resourceType: 'secrets' },
          { targetOrgId: 'org-platform', resourceType: 'secrets' }
        ]
      }
    });

    expect(res.statusCode).toBe(200);
    const body = res.json<{
      results: Array<{ targetOrgId: string; resourceType: string; allowed: boolean; reason: string }>;
    }>();
    expect(body.results).toHaveLength(2);
    expect(body.results[0].allowed).toBe(true);
    expect(body.results[1].allowed).toBe(true);
  });

  it('denies access after revoking a principal on a single leaf organization', async () => {
    const before = await server.inject({
      method: 'POST',
      url: '/v1/authorize',
      payload: {
        userId: 'oidc|bob',
        targetOrgId: 'org-compute',
        resourceType: 'deployments'
      }
    });
    expect(before.statusCode).toBe(200);
    expect(before.json<{ allowed: boolean }>().allowed).toBe(true);

    const revokeRes = await server.inject({
      method: 'POST',
      url: '/v1/revoke',
      payload: {
        userId: 'oidc|bob',
        orgId: 'org-compute',
        resourceType: 'deployments'
      }
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.json<{ revoked: boolean }>().revoked).toBe(true);

    const after = await server.inject({
      method: 'POST',
      url: '/v1/authorize',
      payload: {
        userId: 'oidc|bob',
        targetOrgId: 'org-compute',
        resourceType: 'deployments'
      }
    });
    expect(after.statusCode).toBe(200);
    expect(after.json<{ allowed: boolean }>().allowed).toBe(false);
  });
});
