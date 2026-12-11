#!/usr/bin/env bash
set -euo pipefail

cat <<'EOF' > /workspace/src/server.ts
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import {
  createPool,
  getDescendantOrgs,
  insertRevocation,
  queryPermissionLookup
} from './db.js';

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
  userId: string;
  targetOrgId: string;
  resourceType: string;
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

  // Tenant-scoped in-memory permission cache with per-principal index for O(k) invalidation
  const decisionCache = new Map<string, CachedDecision>();
  const userCacheKeys = new Map<string, Set<string>>();

  function cacheKey(userId: string, targetOrgId: string, resourceType: string): string {
    return JSON.stringify([userId, targetOrgId, resourceType]);
  }

  function setCachedDecision(entry: CachedDecision): void {
    const key = cacheKey(entry.userId, entry.targetOrgId, entry.resourceType);
    decisionCache.set(key, entry);
    let keys = userCacheKeys.get(entry.userId);
    if (!keys) {
      keys = new Set<string>();
      userCacheKeys.set(entry.userId, keys);
    }
    keys.add(key);
  }

  async function evaluatePermission(
    userId: string,
    targetOrgId: string,
    resourceType: string
  ): Promise<{ allowed: boolean; reason: string; cacheHit: boolean }> {
    const key = cacheKey(userId, targetOrgId, resourceType);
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

    setCachedDecision({
      userId,
      targetOrgId,
      resourceType,
      allowed,
      reason
    });

    return {
      allowed,
      reason,
      cacheHit: false
    };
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

    return evaluatePermission(body.userId, body.targetOrgId, body.resourceType);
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

      const decision = await evaluatePermission(userId, check.targetOrgId, check.resourceType);
      results.push({
        targetOrgId: check.targetOrgId,
        resourceType: check.resourceType,
        allowed: decision.allowed,
        reason: decision.reason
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
    const descendants = await getDescendantOrgs(pool, orgId);
    const affectedOrgs = new Set<string>([orgId, ...descendants]);

    let invalidatedCount = 0;
    const keys = userCacheKeys.get(userId);
    if (keys) {
      for (const key of Array.from(keys)) {
        const entry = decisionCache.get(key);
        if (!entry) {
          keys.delete(key);
          continue;
        }
        const orgMatches = affectedOrgs.has(entry.targetOrgId);
        const resourceMatches = resourceType === '*' || entry.resourceType === resourceType;
        if (orgMatches && resourceMatches) {
          decisionCache.delete(key);
          keys.delete(key);
          invalidatedCount += 1;
        }
      }
      if (keys.size === 0) {
        userCacheKeys.delete(userId);
      }
    }

    return {
      revoked,
      invalidatedCount
    };
  });

  return app;
}
EOF

tsc --noEmit
vitest run test/smoke.spec.ts
