# Consolidated <= 512 MB / 0.1 vCPU multi-stage sandbox
# Stage 1: Go PID 1 signal-reaping supervisor (lazy-spawns FastAPI on port 8001)
# Stage 2: Pure-Rust musl veriledger-verify CLI (veriledger.v1 SHA-256 verifier)
# Stage 3: python:3.12-slim non-root 10001, MALLOC_ARENA_MAX=2, zero grpcio
