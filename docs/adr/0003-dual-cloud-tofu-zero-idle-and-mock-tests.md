# ADR 0003: Dual-Cloud OpenTofu (`Zero-Idle` GCP + Modular AWS) & Native `mock_provider` Tests

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

The infrastructure showcase must demonstrate production-grade, policy-checked IaC across both GCP and AWS while strictly obeying two constraints:
1. Live GCP steady-state cost MUST remain `$0.00/mo`, with any ephemeral Spot GKE Autopilot burst strictly opt-in, time-bounded (`<= 4h`), and cost-capped (`<= $5.00` default, `$8.00` hard cap).
2. CI and local validation must verify module wiring, resource attributes, security compliance (`tflint`, `checkov` with `soft_fail: false`), and policy invariants without spinning up real AWS/GCP billable infrastructure or heavy LocalStack containers.

## Decision

1. **Modular OpenTofu 1.8+ (`infra/gcp/` and `infra/aws/`):**
   - **GCP (`infra/gcp/`):** Cloud Run v2 (`min_instance_count = 0`, `h2c` port `8000` for `--use-http2`), Artifact Registry, Cloud Trace writer SA, and Spot GKE Autopilot (`0.25 vCPU / 512 MiB` workloads) gated behind `var.enable_ephemeral_gke` (default `false`), `burst_ttl_hours <= 4`, and `burst_budget_usd` (`5.0` default, `8.0` hard validation cap). Zero Cloud SQL, Cloud NAT, External ALB, or GCE VMs exist when `enable_ephemeral_gke = false`.
   - **AWS (`infra/aws/`):** Isolated VPC (private subnets, zero expensive idle NAT gateways by default), IAM IRSA OIDC role, encrypted private RDS PostgreSQL (`iam_database_authentication_enabled = true`, `backup_retention_period = 7`), TLS-enforced MSK cluster, and EKS/ECS compute definitions.
2. **Native OpenTofu 1.8+ `tests/*.tftest.hcl` with `mock_provider`:**
   - Assert `$0.00` steady-state resource counts (`zero_idle.tftest.hcl`) and AWS security/encryption/network invariants (`infra_aws.tftest.hcl`) using `mock_provider "google" {}` and `mock_provider "aws" {}`.
3. **Strict Checkov (`soft_fail: false`) + Explicit Inline Skips:**
   - Both clouds enforce `soft_fail: false`. Rules that directly conflict with zero-idle / demo cost caps (such as paid KMS CMKs, NAT gateways, or Enhanced Monitoring) use explicit `#checkov:skip=<ID>:<justification>` comments rather than weakening Checkov globally.

## Consequences

- **Positive:** Fast, deterministic IaC unit tests in CI (`tofu test`) with zero cloud credentials, zero LocalStack resource bloat, and provable `$0.00/mo` GCP idle cost.
- **Negative:** `mock_provider` tests validate HCL expressions, variable validation, and planned resource attributes rather than live cloud API quota/IAM runtime behavior; live applies remain gated behind manual confirmation.

## Alternatives Rejected

- **LocalStack Community for AWS testing:** Rejected because LocalStack Community omits/stubs key EKS/MSK/RDS parity features and adds multi-GB Docker overhead in CI.
- **Always-on GKE Standard / Cloud SQL / AWS NAT Gateways:** Rejected because idle hourly charges violate the `$0.00/mo` steady-state requirement.
- **Global Checkov `soft_fail: true`:** Rejected because it masks real regressions in encryption, public-access flags, or IAM least-privilege.
