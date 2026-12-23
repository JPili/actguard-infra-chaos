# syntax=docker/dockerfile:1.7
# Copyright 2026 JPili. Licensed under the Apache-2.0 License.
#
# Multi-target <= 512 MB container build:
#   - Default final target (`render-consolidated`): Consolidated 1-container Render sandbox
#     combining official ghcr.io/jpili/actguard:latest (/actguard PID 1) +
#     official ghcr.io/jpili/veriledger:latest (/veriledger static musl gRPC/REST) +
#     real services/chaos-engine FastAPI (1 uvicorn worker, pure-HTTP OTLP, 0 grpcio,
#     lazy-spawned and auto-reaped after 5m idle).
#   - Self-contained CI / local target (`--target standalone-ci`): Builds local Go supervisor +
#     Rust SHA-256 CLI verifier + chaos-engine with zero external GHCR pull dependencies so
#     kind-chaos CI and docker-compose remain 100% self-contained.

ARG ACTGUARD_IMAGE=ghcr.io/jpili/actguard:latest
ARG VERILEDGER_IMAGE=ghcr.io/jpili/veriledger:latest

FROM golang:1.27-alpine AS supervisor-builder
WORKDIR /src/supervisor
COPY docker/supervisor/go.mod docker/supervisor/main.go ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/supervisor .

FROM rust:1-slim AS verifier-builder
RUN apt-get update && \
    apt-get install -y --no-install-recommends musl-tools && \
    rm -rf /var/lib/apt/lists/* && \
    rustup target add x86_64-unknown-linux-musl
WORKDIR /src/verifier
COPY docker/verifier/Cargo.toml ./
COPY docker/verifier/src ./src
RUN cargo build --release --target x86_64-unknown-linux-musl
RUN mkdir -p /out && cp target/x86_64-unknown-linux-musl/release/veriledger-verify /out/veriledger-verify

FROM python:3.12-slim AS chaos-base

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    MALLOC_ARENA_MAX=2 \
    GOMEMLIMIT=140MiB \
    GOGC=50 \
    ACTGUARD_PRESETS_PATH=/app/contracts/presets.v1.json

WORKDIR /app/services/chaos-engine

COPY contracts /app/contracts
COPY services/chaos-engine/pyproject.toml /app/services/chaos-engine/pyproject.toml
COPY services/chaos-engine/app /app/services/chaos-engine/app

RUN apt-get update && \
    apt-get upgrade -y --no-install-recommends && \
    apt-get install -y --no-install-recommends ca-certificates && \
    rm -rf /var/lib/apt/lists/* && \
    pip install --no-cache-dir --no-compile --upgrade pip setuptools wheel && \
    pip install --no-cache-dir --no-compile /app/services/chaos-engine && \
    ! pip list | grep -qi grpcio && \
    pip uninstall -y pip setuptools wheel && \
    rm -rf /usr/local/lib/python3.12/ensurepip /root/.cache && \
    groupadd -g 10001 actguard && \
    useradd -u 10001 -g 10001 -m -s /sbin/nologin actguard && \
    chown -R 10001:10001 /app

# ------------------------------------------------------------------------------
# Target 1: Self-contained CI / local kind-chaos & docker-compose image
# Build with: docker build --target standalone-ci -f docker/Dockerfile .
# ------------------------------------------------------------------------------
FROM chaos-base AS standalone-ci

ENV PORT=8000 \
    INTERNAL_PORT=8082 \
    ACTGUARD_IDLE_REAP_SECONDS=300 \
    VERILEDGER_GRPC_ADDR=127.0.0.1:50051

COPY --from=supervisor-builder /out/supervisor /usr/local/bin/supervisor
COPY --from=verifier-builder /out/veriledger-verify /usr/local/bin/veriledger-verify

USER 10001:10001

EXPOSE 8000

ENTRYPOINT ["/usr/local/bin/supervisor"]

# ------------------------------------------------------------------------------
# Target 2: Dedicated Cloud Run Eval Service (chDB + RLVR + chaos-engine, 0 GHCR pulls)
# Build with: docker build --target chaos-eval -f docker/Dockerfile .
# ------------------------------------------------------------------------------
FROM python:3.12-slim AS chdb-builder

RUN pip install --no-cache-dir --no-compile --target /opt/chdb-site "chdb>=3.0.0,<4.0.0" && \
    rm -rf /root/.cache

FROM chaos-base AS chaos-eval

COPY --from=chdb-builder --chown=10001:10001 /opt/chdb-site /opt/chdb-site

ENV PORT=8080 \
    CHDB_DATA_DIR=/tmp/chdb \
    PYTHONPATH=/opt/chdb-site

USER 10001:10001

EXPOSE 8080

CMD ["sh", "-c", "exec python3 -B -m uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8080} --workers 1 --loop uvloop --no-access-log"]

# ------------------------------------------------------------------------------
# Target 3 (Default): Consolidated 1-Container Render Sandbox (<= 512 MB)
# Pulls official Go PID 1 (/actguard) + Rust static musl (/veriledger) + lazy chaos-engine
# Optional DB isolation: set VERILEDGER_DATABASE_URL to point /veriledger at its own
# Neon DB/schema; otherwise actguard (outbox_events) and veriledger (veriledger_outbox_events)
# coexist cleanly on a shared DATABASE_URL.
# Build with: docker build -f docker/Dockerfile .
# ------------------------------------------------------------------------------
FROM ${ACTGUARD_IMAGE} AS actguard-bin
FROM ${VERILEDGER_IMAGE} AS veriledger-bin

FROM chaos-base AS render-consolidated

COPY --chmod=0755 --from=actguard-bin /actguard /actguard
COPY --chmod=0755 --from=veriledger-bin /veriledger /veriledger

ENV PORT=8080 \
    HTTP_ADDR=127.0.0.1:8081 \
    GRPC_ADDR=127.0.0.1:50051 \
    ACTGUARD_VERILEDGER_BIN=/veriledger \
    ACTGUARD_VERILEDGER_ADDR=127.0.0.1:50051 \
    ACTGUARD_VERILEDGER_HTTP_URL=http://127.0.0.1:8081 \
    ACTGUARD_CHAOS_WORKER_CMD="python3 -B -m uvicorn app.main:app --host 127.0.0.1 --port 8082 --workers 1 --loop uvloop --no-access-log" \
    ACTGUARD_CHAOS_WORKER_DIR=/app/services/chaos-engine \
    ACTGUARD_CHAOS_WORKER_ADDR=127.0.0.1:8082 \
    ACTGUARD_CHAOS_IDLE_TTL=5m \
    VERILEDGER_GRPC_ADDR=127.0.0.1:50051

USER 10001:10001

EXPOSE 8080

ENTRYPOINT ["/actguard", "serve"]
