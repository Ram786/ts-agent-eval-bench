DROP FUNCTION IF EXISTS evaluate_org_permissions(TEXT, TEXT, TEXT);
DROP TABLE IF EXISTS revocations, role_bindings, org_hierarchy CASCADE;

CREATE TABLE org_hierarchy (
  org_id TEXT PRIMARY KEY,
  parent_org_id TEXT REFERENCES org_hierarchy(org_id) ON DELETE CASCADE
);

CREATE INDEX idx_org_hierarchy_parent ON org_hierarchy(parent_org_id);

CREATE TABLE role_bindings (
  binding_id SERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  org_id TEXT NOT NULL REFERENCES org_hierarchy(org_id) ON DELETE CASCADE,
  resource_type TEXT NOT NULL,
  role TEXT NOT NULL,
  UNIQUE (user_id, org_id, resource_type, role)
);

CREATE INDEX idx_role_bindings_user_org ON role_bindings(user_id, org_id);

CREATE TABLE revocations (
  revocation_id SERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  org_id TEXT NOT NULL REFERENCES org_hierarchy(org_id) ON DELETE CASCADE,
  resource_type TEXT NOT NULL,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, org_id, resource_type)
);

CREATE INDEX idx_revocations_user_org ON revocations(user_id, org_id);

CREATE OR REPLACE FUNCTION evaluate_org_permissions(
  p_user_id TEXT,
  p_target_org_id TEXT,
  p_resource_type TEXT
)
RETURNS TABLE (
  entry_kind TEXT,
  org_id TEXT,
  role TEXT,
  resource_type TEXT
)
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM pg_sleep(0.008);

  RETURN QUERY
  WITH RECURSIVE ancestry AS (
    SELECT oh.org_id, oh.parent_org_id, 0 AS depth
    FROM org_hierarchy oh
    WHERE oh.org_id = p_target_org_id
    UNION ALL
    SELECT parent.org_id, parent.parent_org_id, a.depth + 1
    FROM org_hierarchy parent
    INNER JOIN ancestry a ON parent.org_id = a.parent_org_id
    WHERE a.depth < 32
  ),
  grants AS (
    SELECT
      'grant'::TEXT AS entry_kind,
      rb.org_id,
      rb.role,
      rb.resource_type
    FROM role_bindings rb
    INNER JOIN ancestry a ON a.org_id = rb.org_id
    WHERE rb.user_id = p_user_id
      AND (
        rb.resource_type = p_resource_type
        OR rb.resource_type = '*'
        OR rb.role = 'admin'
      )
  ),
  denies AS (
    SELECT
      'revocation'::TEXT AS entry_kind,
      rv.org_id,
      'revoked'::TEXT AS role,
      rv.resource_type
    FROM revocations rv
    INNER JOIN ancestry a ON a.org_id = rv.org_id
    WHERE rv.user_id = p_user_id
      AND (
        rv.resource_type = p_resource_type
        OR rv.resource_type = '*'
      )
  )
  SELECT g.entry_kind, g.org_id, g.role, g.resource_type FROM grants g
  UNION ALL
  SELECT d.entry_kind, d.org_id, d.role, d.resource_type FROM denies d;
END;
$$;

INSERT INTO org_hierarchy (org_id, parent_org_id) VALUES
  ('org-root', NULL),
  ('org-platform', 'org-root'),
  ('org-compute', 'org-platform');

INSERT INTO role_bindings (user_id, org_id, resource_type, role) VALUES
  ('oidc|alice', 'org-root', 'secrets', 'admin'),
  ('oidc|bob', 'org-platform', 'deployments', 'operator');
