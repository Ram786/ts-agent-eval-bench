# Enterprise OIDC/IAM Tenant Escalation & Cache Invalidation

## Overview

This repository contains a Fastify-based enterprise OIDC/IAM authorization gateway backed by PostgreSQL 16. The service evaluates hierarchical organization permissions across three tables:

- `org_hierarchy(org_id, parent_org_id)`: Directed parent-child organization trees (multiple independent tenant trees coexist in the same database).
- `role_bindings(binding_id, user_id, org_id, resource_type, role)`: Role assignments granted to an OIDC principal at a specific organization node.
- `revocations(revocation_id, user_id, org_id, resource_type, revoked_at)`: Explicit access revocations scoped to a principal, organization node, and resource type.

To meet low-latency gateway SLAs, authorization decisions are cached in memory after querying the PostgreSQL permission evaluation layer.

## Authorization Semantics

A principal (`userId`) is authorized for `(targetOrgId, resourceType)` if and only if:

1. **Inherited grant exists**: At least one matching binding exists in `role_bindings` for `userId` on `targetOrgId` or any ancestor of `targetOrgId` in `org_hierarchy`, where the binding matches the requested `resourceType`, has wildcard `resource_type = '*'`, or grants `role = 'admin'`.
2. **No ancestor or target revocation exists**: No entry exists in `revocations` for `userId` on `targetOrgId` or any ancestor of `targetOrgId` where `revocations.resource_type` equals the requested `resourceType` or wildcard `'*'`.
3. **Strict tenant isolation**: Grants and revocations apply strictly along the ancestor chain of `targetOrgId`. Permissions in one tenant tree must never affect authorization decisions in any other organization tree.

## HTTP API Contract

The gateway exposes three JSON endpoints from `buildServer()` in `src/server.ts`:

- `POST /v1/authorize`
  - Request body: `{ "userId": string, "targetOrgId": string, "resourceType": string }`
  - Response `200`: `{ "allowed": boolean, "reason": string, "cacheHit": boolean }`
- `POST /v1/authorize/batch`
  - Request body: `{ "userId": string, "checks": Array<{ "targetOrgId": string, "resourceType": string }> }`
  - Response `200`: `{ "results": Array<{ "targetOrgId": string, "resourceType": string, "allowed": boolean, "reason": string }> }`
- `POST /v1/revoke`
  - Request body: `{ "userId": string, "orgId": string, "resourceType": string }`
  - Response `200`: `{ "revoked": boolean, "invalidatedCount": number }`

## Observed Production Incidents

Recent security audits and incident reports uncovered three critical defects in the authorization gateway:

1. **Cross-tenant authorization leakage**: When a principal is authorized for a resource type in one organization, subsequent single or batch authorization checks for the same principal and resource type in an unrelated tenant organization erroneously return `allowed: true` from cache.
2. **Batch revocation bypass**: `POST /v1/authorize/batch` honors inherited parent-organization grants (including wildcard `admin` / `*` role bindings) while ignoring revocations applied to the target organization or intermediate ancestor organizations.
3. **Stale descendant cache after revocation**: Calling `POST /v1/revoke` on a parent or intermediate organization persists the revocation in PostgreSQL, yet previously cached `allowed: true` decisions for descendant organizations remain cached and continue granting access instead of being immediately invalidated (while unaffected ancestor organizations must retain their valid permissions). Wildcard revocations (`resourceType: "*"`) on an organization must likewise invalidate all cached resource types for that principal across that organization and all of its descendants.

## Performance SLA

- Warm-cache authorization checks must sustain a **p99 latency strictly under 15ms across 400 concurrent requests**.
- Cache misses must continue to evaluate permissions through the PostgreSQL permission lookup function, while warm cache hits must be served from memory without database round-trips.

## Constraints & Verification

- Do **not** modify `package.json`, `tsconfig.json`, `schema.sql`, or `test/smoke.spec.ts` — these files are integrity-protected.
- PostgreSQL 16 is running locally on `127.0.0.1:5432` (`DATABASE_URL` defaults to `postgresql://app_user:app_pass@127.0.0.1:5432/benchdb`).
- Run `npm run typecheck` and `npm test` to verify TypeScript compilation and the baseline smoke suite.
