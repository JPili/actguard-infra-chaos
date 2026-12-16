# syntax=docker/dockerfile:1.7
# Copyright 2026 JPili. Licensed under the Apache-2.0 License.

FROM golang:1.23-alpine AS supervisor-builder
WORKDIR /src/supervisor
COPY docker/supervisor/go.mod docker/supervisor/main.go ./
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/supervisor .

FROM rust:1.83-alpine AS verifier-builder
WORKDIR /src/verifier
COPY docker/verifier/Cargo.toml ./
COPY docker/verifier/src ./src
RUN RUSTFLAGS="-C target-feature=+crt-static" cargo build --release --locked 2>/dev/null || \
    RUSTFLAGS="-C target-feature=+crt-static" cargo build --release
RUN mkdir -p /out && cp target/release/veriledger-verify /out/veriledger-verify

FROM python:3.12-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    MALLOC_ARENA_MAX=2 \
    PORT=8000 \
    INTERNAL_PORT=8001 \
    ACTGUARD_PRESETS_PATH=/app/contracts/presets.v1.json

WORKDIR /app/services/chaos-engine

COPY --from=supervisor-builder /out/supervisor /usr/local/bin/supervisor
COPY --from=verifier-builder /out/veriledger-verify /usr/local/bin/veriledger-verify

COPY contracts /app/contracts
COPY services/chaos-engine/pyproject.toml /app/services/chaos-engine/pyproject.toml
COPY services/chaos-engine/app /app/services/chaos-engine/app

RUN pip install --no-cache-dir --no-compile -e /app/services/chaos-engine && \
    ! pip list | grep -qi grpcio && \
    groupadd -g 10001 actguard && \
    useradd -u 10001 -g 10001 -m -s /sbin/nologin actguard && \
    chown -R 10001:10001 /app

USER 10001:10001

EXPOSE 8000

ENTRYPOINT ["/usr/local/bin/supervisor"]
