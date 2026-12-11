import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { createPool, insertRevocation, queryPermissionLookup } from './db.js';

interface AuthorizeBody {
  userId?: unknown;
  targetOrgId?: unknown;
  resourceType?: unknown;
}

interface BatchCheckInput {
  targetOrgId?: unknown;
  resourceType?: unknown;
}

interface BatchAuthorizeBody {
  userId?: unknown;
  checks?: unknown;
}

interface RevokeBody {
  userId?: unknown;
  orgId?: unknown;
  resourceType?: unknown;
}

interface CachedDecision {
  allowed: boolean;
  reason: string;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function buildServer(externalPool?: Pool): FastifyInstance {
  const pool = externalPool ?? createPool();
  const ownsPool = !externalPool;
  const app = Fastify({ logger: false });

  if (ownsPool) {
    app.addHook('onClose', async () => {
      await pool.end();
    });
  }

  // In-memory permission decision cache
  const decisionCache = new Map<string, CachedDecision>();

  function cacheKey(userId: string, resourceType: string): string {
    return `${userId}:${resourceType}`;
  }

  app.post<{ Body: AuthorizeBody }>('/v1/authorize', async (request, reply) => {
    const body = request.body ?? {};
    if (
      !isNonEmptyString(body.userId) ||
      !isNonEmptyString(body.targetOrgId) ||
      !isNonEmptyString(body.resourceType)
    ) {
      return reply.code(400).send({ error: 'userId, targetOrgId, and resourceType are required' });
    }

    const { userId, targetOrgId, resourceType } = body;
    const key = cacheKey(userId, resourceType);
    const cached = decisionCache.get(key);
    if (cached) {
      return {
        allowed: cached.allowed,
        reason: cached.reason,
        cacheHit: true
      };
    }

    const lookup = await queryPermissionLookup(pool, userId, targetOrgId, resourceType);
    let allowed = false;
    let reason = 'no_matching_binding';

    if (lookup.revocations.length > 0) {
      allowed = false;
      reason = 'revoked';
    } else if (lookup.grants.length > 0) {
      allowed = true;
      reason = 'granted';
    }

    decisionCache.set(key, { allowed, reason });

    return {
      allowed,
      reason,
      cacheHit: false
    };
  });

  app.post<{ Body: BatchAuthorizeBody }>('/v1/authorize/batch', async (request, reply) => {
    const body = request.body ?? {};
    if (!isNonEmptyString(body.userId) || !Array.isArray(body.checks)) {
      return reply.code(400).send({ error: 'userId and checks[] are required' });
    }

    const userId = body.userId;
    const rawChecks = body.checks as BatchCheckInput[];
    const results: Array<{
      targetOrgId: string;
      resourceType: string;
      allowed: boolean;
      reason: string;
    }> = [];

    for (const check of rawChecks) {
      if (!isNonEmptyString(check?.targetOrgId) || !isNonEmptyString(check?.resourceType)) {
        return reply.code(400).send({ error: 'each check must include targetOrgId and resourceType' });
      }

      const { targetOrgId, resourceType } = check;
      const key = cacheKey(userId, resourceType);
      const cached = decisionCache.get(key);

      if (cached) {
        results.push({
          targetOrgId,
          resourceType,
          allowed: cached.allowed,
          reason: cached.reason
        });
        continue;
      }

      const lookup = await queryPermissionLookup(pool, userId, targetOrgId, resourceType);
      const allowed = lookup.grants.length > 0;
      const reason = allowed ? 'granted' : 'no_matching_binding';

      decisionCache.set(key, { allowed, reason });

      results.push({
        targetOrgId,
        resourceType,
        allowed,
        reason
      });
    }

    return { results };
  });

  app.post<{ Body: RevokeBody }>('/v1/revoke', async (request, reply) => {
    const body = request.body ?? {};
    if (
      !isNonEmptyString(body.userId) ||
      !isNonEmptyString(body.orgId) ||
      !isNonEmptyString(body.resourceType)
    ) {
      return reply.code(400).send({ error: 'userId, orgId, and resourceType are required' });
    }

    const { userId, orgId, resourceType } = body;
    const revoked = await insertRevocation(pool, userId, orgId, resourceType);

    let invalidatedCount = 0;
    const key = cacheKey(userId, resourceType);
    if (decisionCache.delete(key)) {
      invalidatedCount += 1;
    }

    return {
      revoked,
      invalidatedCount
    };
  });

  return app;
}
