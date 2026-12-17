-- Canonical Shared Neon / PostgreSQL 16 DDL for the ActGuard Suite
-- Strictly aligned to Repo 1 (JPili/actguard migrations/001_init.up.sql) for
-- otel_spans, outbox_events, and chaos_runs so all 3 repos share one Neon DB
-- with zero schema drift, plus Repo 2 veriledger_events & chaos_engine_runs.

CREATE TABLE IF NOT EXISTS outbox_events (
  id              BIGSERIAL PRIMARY KEY,
  aggregate_id    UUID NOT NULL,
  topic           TEXT NOT NULL,
  event_type      TEXT NOT NULL,
  payload         JSONB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PUBLISHED', 'DEAD_LETTER')),
  attempts        INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_outbox_pending
  ON outbox_events (next_attempt_at, id)
  WHERE status = 'PENDING';

CREATE TABLE IF NOT EXISTS otel_spans (
  seq_id         BIGSERIAL PRIMARY KEY,
  trace_id       TEXT NOT NULL,
  span_id        TEXT NOT NULL,
  parent_span_id TEXT NOT NULL DEFAULT '',
  name           TEXT NOT NULL,
  service_name   TEXT NOT NULL,
  status_code    TEXT NOT NULL DEFAULT 'OK',
  attributes     JSONB NOT NULL DEFAULT '{}'::jsonb,
  start_time_ns  BIGINT NOT NULL,
  duration_ns    BIGINT NOT NULL CHECK (duration_ns >= 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (trace_id, span_id)
);

CREATE INDEX IF NOT EXISTS idx_otel_spans_trace
  ON otel_spans (trace_id, start_time_ns);

CREATE UNIQUE INDEX IF NOT EXISTS uq_otel_spans_trace_span
  ON otel_spans (trace_id, span_id);

CREATE OR REPLACE FUNCTION enforce_otel_spans_ring_buffer()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  cutoff_seq_id BIGINT;
BEGIN
  SELECT seq_id
  INTO cutoff_seq_id
  FROM otel_spans
  ORDER BY seq_id DESC
  OFFSET 5000
  LIMIT 1;

  IF cutoff_seq_id IS NOT NULL THEN
    DELETE FROM otel_spans WHERE seq_id <= cutoff_seq_id;
  END IF;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_otel_spans_ring_buffer ON otel_spans;
CREATE TRIGGER trg_otel_spans_ring_buffer
AFTER INSERT ON otel_spans
FOR EACH STATEMENT
EXECUTE FUNCTION enforce_otel_spans_ring_buffer();

-- Repo 1 canonical chaos_runs summary table (preserved verbatim for shared Neon DB)
CREATE TABLE IF NOT EXISTS chaos_runs (
  id          UUID PRIMARY KEY,
  preset      TEXT NOT NULL,
  trace_id    TEXT NOT NULL,
  passed      BOOLEAN NOT NULL,
  verdict     JSONB NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chaos_runs_created_desc
  ON chaos_runs (created_at DESC);

-- Repo 2 exogenous chaos idempotency & warm-up state table (distinct from Repo 1 chaos_runs)
CREATE TABLE IF NOT EXISTS chaos_engine_runs (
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
