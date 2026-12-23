-- Additive ClickHouse Analytical OTel Sink DDL for ActGuard Chaos Suite
-- Companion to PostgreSQL DDL in contracts/otel_spans.sql (left unaltered).

CREATE TABLE IF NOT EXISTS actguard_otel_spans
(
    trace_id       String,
    span_id        String,
    parent_span_id String DEFAULT '',
    name           LowCardinality(String),
    service_name   LowCardinality(String),
    status_code    LowCardinality(String) DEFAULT 'OK',
    attributes     String DEFAULT '{}',
    start_time_ns  Int64,
    duration_ns    UInt64,
    created_at     DateTime64(3, 'UTC') DEFAULT now64(3)
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(created_at)
ORDER BY (service_name, status_code, start_time_ns, trace_id, span_id);

CREATE TABLE IF NOT EXISTS actguard_latency_p95_1m
(
    bucket_minute   DateTime('UTC'),
    service_name    LowCardinality(String),
    status_code     LowCardinality(String),
    span_count      SimpleAggregateFunction(sum, UInt64),
    duration_p50_ns AggregateFunction(quantile(0.50), UInt64),
    duration_p95_ns AggregateFunction(quantile(0.95), UInt64),
    duration_p99_ns AggregateFunction(quantile(0.99), UInt64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toYYYYMM(bucket_minute)
ORDER BY (service_name, status_code, bucket_minute);

CREATE MATERIALIZED VIEW IF NOT EXISTS actguard_latency_p95_mv
TO actguard_latency_p95_1m
AS
SELECT
    toStartOfMinute(created_at)      AS bucket_minute,
    service_name,
    status_code,
    sum(toUInt64(1))                 AS span_count,
    quantileState(0.50)(duration_ns) AS duration_p50_ns,
    quantileState(0.95)(duration_ns) AS duration_p95_ns,
    quantileState(0.99)(duration_ns) AS duration_p99_ns
FROM actguard_otel_spans
GROUP BY
    bucket_minute,
    service_name,
    status_code;

-- Analytical latency rollup query:
-- SELECT
--     service_name,
--     status_code,
--     sum(span_count)                      AS total_spans,
--     quantileMerge(0.50)(duration_p50_ns) AS p50_ns,
--     quantileMerge(0.95)(duration_p95_ns) AS p95_ns,
--     quantileMerge(0.99)(duration_p99_ns) AS p99_ns
-- FROM actguard_latency_p95_1m
-- GROUP BY service_name, status_code
-- ORDER BY service_name, status_code;
