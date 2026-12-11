DROP TABLE IF EXISTS pick_audit_log, store_device_state CASCADE;

CREATE TABLE store_device_state (
  store_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  total_picked INTEGER NOT NULL DEFAULT 0,
  reported_temp_c DOUBLE PRECISION NOT NULL DEFAULT 0,
  last_seq BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (store_id, device_id)
);

CREATE TABLE pick_audit_log (
  event_id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  device_seq BIGINT NOT NULL,
  picked_qty_delta INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
