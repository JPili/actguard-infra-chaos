# syntax=docker/dockerfile:1.7
# Copyright 2026 JPili. Licensed under the Apache-2.0 License.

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

FROM python:3.12-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    MALLOC_ARENA_MAX=2 \
    GOMEMLIMIT=140MiB \
    GOGC=50 \
    PORT=8000 \
    INTERNAL_PORT=8082 \
    VERILEDGER_GRPC_ADDR=127.0.0.1:50051 \
    ACTGUARD_PRESETS_PATH=/app/contracts/presets.v1.json

WORKDIR /app/services/chaos-engine

COPY --from=supervisor-builder /out/supervisor /usr/local/bin/supervisor
COPY --from=verifier-builder /out/veriledger-verify /usr/local/bin/veriledger-verify

COPY contracts /app/contracts
COPY services/chaos-engine/pyproject.toml /app/services/chaos-engine/pyproject.toml
COPY services/chaos-engine/app /app/services/chaos-engine/app

RUN apt-get update && \
    apt-get upgrade -y --no-install-recommends && \
    rm -rf /var/lib/apt/lists/* && \
    pip install --no-cache-dir --no-compile --upgrade pip setuptools wheel && \
    pip install --no-cache-dir --no-compile /app/services/chaos-engine && \
    ! pip list | grep -qi grpcio && \
    pip uninstall -y pip setuptools wheel && \
    rm -rf /usr/local/lib/python3.12/ensurepip /root/.cache && \
    groupadd -g 10001 actguard && \
    useradd -u 10001 -g 10001 -m -s /sbin/nologin actguard && \
    chown -R 10001:10001 /app

USER 10001:10001

EXPOSE 8000

ENTRYPOINT ["/usr/local/bin/supervisor"]
