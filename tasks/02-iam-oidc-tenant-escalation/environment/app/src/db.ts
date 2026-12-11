import { Pool } from 'pg';

export const DEFAULT_DATABASE_URL = 'postgresql://app_user:app_pass@127.0.0.1:5432/benchdb';

export interface PermissionGrant {
  orgId: string;
  role: string;
  resourceType: string;
}

export interface PermissionRevocation {
  orgId: string;
  resourceType: string;
}

export interface PermissionLookupResult {
  grants: PermissionGrant[];
  revocations: PermissionRevocation[];
}

interface RawPermissionRow {
  entry_kind: 'grant' | 'revocation';
  org_id: string;
  role: string;
  resource_type: string;
}

export function createPool(): Pool {
  return new Pool({
    connectionString: process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
    max: 5
  });
}

export async function queryPermissionLookup(
  pool: Pool,
  userId: string,
  targetOrgId: string,
  resourceType: string
): Promise<PermissionLookupResult> {
  const result = await pool.query<RawPermissionRow>(
    `SELECT entry_kind, org_id, role, resource_type
     FROM evaluate_org_permissions($1, $2, $3)`,
    [userId, targetOrgId, resourceType]
  );

  const grants: PermissionGrant[] = [];
  const revocations: PermissionRevocation[] = [];

  for (const row of result.rows) {
    if (row.entry_kind === 'grant') {
      grants.push({
        orgId: row.org_id,
        role: row.role,
        resourceType: row.resource_type
      });
    } else if (row.entry_kind === 'revocation') {
      revocations.push({
        orgId: row.org_id,
        resourceType: row.resource_type
      });
    }
  }

  return { grants, revocations };
}

export async function insertRevocation(
  pool: Pool,
  userId: string,
  orgId: string,
  resourceType: string
): Promise<boolean> {
  const result = await pool.query<{ revocation_id: number }>(
    `INSERT INTO revocations (user_id, org_id, resource_type)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id, org_id, resource_type)
     DO UPDATE SET revoked_at = NOW()
     RETURNING revocation_id`,
    [userId, orgId, resourceType]
  );

  return (result.rowCount ?? 0) > 0;
}

export async function getDescendantOrgs(pool: Pool, orgId: string): Promise<string[]> {
  const result = await pool.query<{ org_id: string }>(
    `WITH RECURSIVE descendants AS (
       SELECT org_id, 0 AS depth
       FROM org_hierarchy
       WHERE org_id = $1
       UNION ALL
       SELECT child.org_id, d.depth + 1
       FROM org_hierarchy child
       INNER JOIN descendants d ON child.parent_org_id = d.org_id
       WHERE d.depth < 32
     )
     SELECT org_id FROM descendants`,
    [orgId]
  );

  return result.rows.map((r) => r.org_id);
}
