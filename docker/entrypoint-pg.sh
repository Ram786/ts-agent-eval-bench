#!/usr/bin/env bash
set -euo pipefail

mkdir -p /var/run/postgresql /var/log/postgresql
chown -R postgres:postgres /var/run/postgresql /var/log/postgresql
chmod 0755 /var/run/postgresql
chmod 0750 /var/log/postgresql

run_as_pg() {
  setpriv --reuid=postgres --regid=postgres --init-groups "$@"
}

if ! pg_isready -h 127.0.0.1 -p 5432 -q >/dev/null 2>&1; then
  run_as_pg /usr/lib/postgresql/16/bin/pg_ctl \
    -D /var/lib/postgresql/16/main \
    -o "-c config_file=/etc/postgresql/16/main/postgresql.conf" \
    -l /var/log/postgresql/pg.log \
    -w -t 10 start >/dev/null
fi

# Verify readiness on 127.0.0.1:5432
for _ in $(seq 1 50); do
  if pg_isready -h 127.0.0.1 -p 5432 -q >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done

pg_isready -h 127.0.0.1 -p 5432 -q

# Ensure app_user and benchdb exist (idempotent) and reset connection limit before schema load
run_as_pg psql -v ON_ERROR_STOP=1 -q <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user LOGIN PASSWORD 'app_pass' NOSUPERUSER NOCREATEDB NOCREATEROLE;
  ELSE
    ALTER ROLE app_user WITH LOGIN PASSWORD 'app_pass' NOSUPERUSER NOCREATEDB NOCREATEROLE CONNECTION LIMIT -1;
  END IF;
END
$$;
SQL

if ! run_as_pg psql -tAc "SELECT 1 FROM pg_database WHERE datname='benchdb'" | grep -q 1; then
  run_as_pg psql -v ON_ERROR_STOP=1 -q -c "CREATE DATABASE benchdb OWNER postgres;"
fi

run_as_pg psql -v ON_ERROR_STOP=1 -q -d benchdb <<'SQL'
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO app_user;
GRANT CONNECT, TEMP ON DATABASE benchdb TO app_user;
SQL

# Execute task schema if present
if [ -f /workspace/schema.sql ]; then
  run_as_pg psql -v ON_ERROR_STOP=1 -q -d benchdb -f /workspace/schema.sql
  run_as_pg psql -v ON_ERROR_STOP=1 -q -d benchdb <<'SQL'
GRANT USAGE ON SCHEMA public TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public TO app_user;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO app_user;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO app_user;
SQL
fi
