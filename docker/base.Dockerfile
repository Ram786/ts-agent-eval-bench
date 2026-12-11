FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

# Install PostgreSQL 16 (via official PGDG repository for Debian Bookworm) and core tools
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      gnupg \
      git \
      procps \
    && install -d /usr/share/postgresql-common/pgdg \
    && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
         https://www.postgresql.org/media/keys/ACCC4CF8.asc \
    && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" \
         > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update && apt-get install -y --no-install-recommends \
      postgresql-16 \
      postgresql-client-16 \
    && rm -rf /var/lib/apt/lists/*

# Create unprivileged agent user (UID 1001), workspace, and root-only verifier log dir
RUN groupadd -g 1001 agent \
    && useradd -u 1001 -g 1001 -m -s /bin/bash agent \
    && mkdir -p /workspace /logs/verifier \
    && chown -R agent:agent /workspace \
    && chown -R root:root /logs/verifier \
    && chmod 0700 /logs/verifier

# Install shared TypeScript / PostgreSQL / Fastify / MCP dependencies outside /workspace
RUN mkdir -p /opt/shared-deps \
    && cd /opt/shared-deps \
    && npm init -y >/dev/null 2>&1 \
    && npm install --no-audit --no-fund \
      typescript@^5.7.0 \
      tsx@^4.19.0 \
      vitest@^2.1.0 \
      pg@^8.13.0 \
      fastify@^5.1.0 \
      @modelcontextprotocol/sdk@^1.0.0 \
      zod@^3.23.0 \
      @types/node@^22.0.0 \
      @types/pg@^8.11.0 \
    && ln -s /opt/shared-deps/node_modules /node_modules \
    && chown -R root:root /opt/shared-deps \
    && chmod -R a+rX /opt/shared-deps

ENV NODE_PATH=/opt/shared-deps/node_modules
ENV PATH="/opt/shared-deps/node_modules/.bin:${PATH}"

# Configure PostgreSQL 16 for fast air-gapped 127.0.0.1 startup and 256MB-safe memory footprint
RUN printf '%s\n' \
      "listen_addresses = '127.0.0.1'" \
      "port = 5432" \
      "ssl = off" \
      "shared_buffers = 24MB" \
      "work_mem = 4MB" \
      "maintenance_work_mem = 16MB" \
      "effective_cache_size = 64MB" \
      "max_connections = 100" \
      "max_worker_processes = 4" \
      "max_parallel_workers = 2" \
      "log_min_messages = warning" \
      >> /etc/postgresql/16/main/postgresql.conf \
    && printf '%s\n' \
      "local   all             postgres                                peer" \
      "local   all             all                                     md5" \
      "host    all             postgres        127.0.0.1/32            reject" \
      "host    all             postgres        ::1/128                 reject" \
      "host    all             all             127.0.0.1/32            scram-sha-256" \
      "host    all             all             ::1/128                 scram-sha-256" \
      > /etc/postgresql/16/main/pg_hba.conf \
    && chown postgres:postgres /etc/postgresql/16/main/pg_hba.conf \
    && chmod 0640 /etc/postgresql/16/main/pg_hba.conf

# Pre-initialize role app_user and database benchdb during image build so runtime boot is <1s
RUN mkdir -p /var/run/postgresql /var/log/postgresql \
    && chown -R postgres:postgres /var/run/postgresql /var/log/postgresql \
    && setpriv --reuid=postgres --regid=postgres --init-groups \
         /usr/lib/postgresql/16/bin/pg_ctl \
         -D /var/lib/postgresql/16/main \
         -o "-c config_file=/etc/postgresql/16/main/postgresql.conf" \
         -l /var/log/postgresql/pg.log -w start \
    && setpriv --reuid=postgres --regid=postgres --init-groups \
         psql -v ON_ERROR_STOP=1 \
         -c "CREATE ROLE app_user LOGIN PASSWORD 'app_pass' NOSUPERUSER NOCREATEDB NOCREATEROLE;" \
         -c "CREATE DATABASE benchdb OWNER postgres;" \
    && setpriv --reuid=postgres --regid=postgres --init-groups \
         psql -v ON_ERROR_STOP=1 -d benchdb \
         -c "REVOKE CREATE ON SCHEMA public FROM PUBLIC;" \
         -c "GRANT USAGE ON SCHEMA public TO app_user;" \
         -c "GRANT CONNECT, TEMP ON DATABASE benchdb TO app_user;" \
    && setpriv --reuid=postgres --regid=postgres --init-groups \
         /usr/lib/postgresql/16/bin/pg_ctl -D /var/lib/postgresql/16/main -m fast -w stop

COPY entrypoint-pg.sh /usr/local/bin/entrypoint-pg.sh
RUN sed -i 's/\r$//' /usr/local/bin/entrypoint-pg.sh \
    && chmod 0755 /usr/local/bin/entrypoint-pg.sh

WORKDIR /workspace
