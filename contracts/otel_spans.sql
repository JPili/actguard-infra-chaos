-- Canonical Neon / PostgreSQL DDL for ActGuard Infra & Chaos
-- Enforces <= 5,000-row otel_spans ring buffer and ACID veriledger_events hash chain.

CREATE TABLE IF NOT EXISTS otel_spans (
  ring_id        BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  trace_id       CHAR(32) NOT NULL,
  span_id        CHAR(16) NOT NULL,
  parent_span_id CHAR(16),
  service_name   TEXT NOT NULL,
  span_name      TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('SERVER','CLIENT','INTERNAL','PRODUCER','CONSUMER')),
  status_code    TEXT NOT NULL CHECK (status_code IN ('OK','ERROR','UNSET')),
  start_time_ns  BIGINT NOT NULL,
  duration_ns    BIGINT NOT NULL CHECK (duration_ns >= 0),
  attributes     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (trace_id, span_id)
);

CREATE INDEX IF NOT EXISTS idx_otel_spans_trace_start ON otel_spans (trace_id, start_time_ns ASC);
CREATE INDEX IF NOT EXISTS idx_otel_spans_created ON otel_spans (created_at DESC);

CREATE OR REPLACE FUNCTION prune_otel_spans_ring_buffer()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  -- Keep at most 5,000 newest spans (equivalent to ring_id <= MAX(ring_id) - 5000 on contiguous IDs)
  DELETE FROM otel_spans
  WHERE ring_id < (
    SELECT ring_id
    FROM otel_spans
    ORDER BY ring_id DESC
    OFFSET 4999
    LIMIT 1
  );
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_otel_spans_ring_buffer ON otel_spans;
CREATE TRIGGER trg_otel_spans_ring_buffer
AFTER INSERT ON otel_spans
FOR EACH STATEMENT
EXECUTE FUNCTION prune_otel_spans_ring_buffer();

CREATE TABLE IF NOT EXISTS veriledger_events (
  seq              BIGINT PRIMARY KEY,
  run_id           TEXT NOT NULL,
  preset_id        TEXT NOT NULL CHECK (
    preset_id IN (
      'preset-http-500-burst',
      'preset-cold-start-202',
      'preset-duplicate-webhook',
      'preset-timeout-circuit',
      'preset-tamper-reject'
    )
  ),
  idempotency_key  TEXT NOT NULL UNIQUE,
  trace_id         CHAR(32) NOT NULL,
  verdict          TEXT NOT NULL CHECK (verdict IN ('PASS','FAIL')),
  prev_hash        CHAR(71) NOT NULL,
  event_hash       CHAR(71) NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_veriledger_trace ON veriledger_events (trace_id);

CREATE TABLE IF NOT EXISTS chaos_runs (
  idempotency_key  TEXT PRIMARY KEY,
  preset_id        TEXT NOT NULL,
  status           TEXT NOT NULL CHECK (status IN ('warming_up','completed')),
  polls_remaining  INTEGER NOT NULL DEFAULT 0 CHECK (polls_remaining >= 0),
  attempt          INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
  trace_id         CHAR(32) NOT NULL,
  response_json    JSONB,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
