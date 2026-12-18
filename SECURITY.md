# Security Policy

## Supported Versions

Security fixes are applied to the `main` branch.

## Reporting a Vulnerability

Please do not open public issues, pull requests, or discussions for suspected security vulnerabilities.

Use GitHub Private Vulnerability Reporting to submit a confidential report directly to the maintainer:

- https://github.com/JPili/actguard-infra-chaos/security/advisories/new

Include a clear description of the affected component (FastAPI chaos engine, Cloudflare Edge Worker, Helm v3 chart, OpenTofu modules, or Docker packaging), reproduction steps against a local instance, and the observed security impact.

## Scope & Safe Testing

- Test strictly against local or self-hosted instances (`make test` or standalone `demo` mode).
- Do not run automated scanners, fuzzers, or denial-of-service probes against live sandbox deployments (`actguard-infra-chaos-edge.basespan.workers.dev`).
- Public sandboxes run solely on synthetic zero-PII fixtures in `standalone_simulator` mode and never probe external third-party URLs; do not submit real credentials or personal data.

## Response Targets

- Initial acknowledgement: within 3 business days.
- Triage and remediation plan: within 7 business days for confirmed issues.
