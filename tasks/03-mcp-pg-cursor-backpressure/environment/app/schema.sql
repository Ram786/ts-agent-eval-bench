ALTER ROLE app_user CONNECTION LIMIT 8;

DROP TABLE IF EXISTS system_events CASCADE;

CREATE TABLE system_events (
  created_at TIMESTAMPTZ NOT NULL,
  event_id UUID NOT NULL PRIMARY KEY,
  severity TEXT NOT NULL,
  payload TEXT NOT NULL
);

INSERT INTO system_events (created_at, event_id, severity, payload)
SELECT
  CASE
    WHEN k <= 200 THEN
      TIMESTAMPTZ '2026-01-01T00:00:00.000Z' + (k * INTERVAL '10 milliseconds')
    WHEN k <= 2700 THEN
      TIMESTAMPTZ '2026-02-01T00:00:00.000Z' + (((k - 201 + 25) / 50) * INTERVAL '5 milliseconds')
    ELSE
      TIMESTAMPTZ '2026-03-01T00:00:00.000Z' + (((k - 2701) / 50) * INTERVAL '10 milliseconds')
  END AS created_at,
  md5('diag-evt-' || k::text)::uuid AS event_id,
  CASE (k % 10)
    WHEN 0 THEN 'CRITICAL'
    WHEN 1 THEN 'ERROR'
    WHEN 2 THEN 'ERROR'
    WHEN 3 THEN 'WARN'
    WHEN 4 THEN 'WARN'
    ELSE 'INFO'
  END AS severity,
  'node-' || lpad((k % 32)::text, 2, '0')
    || ':sub=' || (ARRAY['thermal', 'power', 'bus', 'storage'])[1 + (k % 4)]
    || ':seq=' || k::text
    || ':trace=' || repeat(md5('trace-' || k::text), 3) AS payload
FROM (
  SELECT ((((g::bigint - 1) * 7919) % 100000) + 1)::int AS k
  FROM generate_series(1, 100000) AS g
) AS perm;

CREATE INDEX idx_system_events_created_id
  ON system_events (created_at ASC, event_id ASC);

CREATE INDEX idx_system_events_severity_created
  ON system_events (severity, created_at DESC);

ANALYZE system_events;
