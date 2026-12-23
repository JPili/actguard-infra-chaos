"""Static syntax and invariant tests for Helm, OpenTofu, Docker, benchmarks, and CI."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, cast

import hcl2
import yaml

REPO_ROOT = Path(__file__).resolve().parents[3]


def _load_yaml(path: Path) -> dict[str, Any]:
    data = yaml.safe_load(path.read_text(encoding="utf-8"))
    assert isinstance(data, dict), f"Expected YAML mapping in {path}"
    return cast(dict[str, Any], data)


def _load_hcl(path: Path) -> dict[str, Any]:
    with path.open("r", encoding="utf-8") as handle:
        data = hcl2.load(handle)
    assert isinstance(data, dict), f"Expected HCL dict in {path}"
    return cast(dict[str, Any], data)


def _var_map(hcl_doc: dict[str, Any]) -> dict[str, dict[str, Any]]:
    merged: dict[str, dict[str, Any]] = {}
    for entry in hcl_doc.get("variable", []):
        if isinstance(entry, dict):
            for name, body in entry.items():
                merged[str(name).strip('"')] = cast(dict[str, Any], body)
    return merged


def test_helm_chart_security_and_resources() -> None:
    chart_dir = REPO_ROOT / "charts" / "actguard"
    chart = _load_yaml(chart_dir / "Chart.yaml")
    assert chart["apiVersion"] == "v2"
    assert chart["name"] == "actguard"

    values = _load_yaml(chart_dir / "values.yaml")
    assert values["podSecurityContext"]["runAsNonRoot"] is True
    assert values["podSecurityContext"]["runAsUser"] == 10001
    assert values["securityContext"]["runAsNonRoot"] is True
    assert values["securityContext"]["runAsUser"] == 10001
    assert values["securityContext"]["readOnlyRootFilesystem"] is True
    assert values["securityContext"]["allowPrivilegeEscalation"] is False
    assert "ALL" in values["securityContext"]["capabilities"]["drop"]
    assert values["pdb"]["enabled"] is True
    assert values["hpa"]["enabled"] is True
    assert values["networkPolicy"]["enabled"] is True
    assert values["otelCollector"]["enabled"] is True
    assert values["testPostgres"]["enabled"] is False

    values_kind = _load_yaml(chart_dir / "values-kind.yaml")
    assert values_kind["replicaCount"] == 3
    assert values_kind["testPostgres"]["enabled"] is True
    assert values_kind["hpa"]["enabled"] is False

    kind_cfg = _load_yaml(chart_dir / "kind-cluster.yaml")
    assert kind_cfg["kind"] == "Cluster"
    assert len(kind_cfg["nodes"]) == 3

    templates_dir = chart_dir / "templates"
    required_templates = (
        "_helpers.tpl",
        "deployment.yaml",
        "service.yaml",
        "pdb.yaml",
        "hpa.yaml",
        "networkpolicy.yaml",
        "otel-collector.yaml",
    )
    for tpl in required_templates:
        assert (templates_dir / tpl).is_file(), f"Missing Helm template: {tpl}"

    dep_text = (templates_dir / "deployment.yaml").read_text(encoding="utf-8")
    assert "MALLOC_ARENA_MAX" in dep_text
    assert "emptyDir:" in dep_text
    assert "mountPath: /tmp" in dep_text

    pdb_text = (templates_dir / "pdb.yaml").read_text(encoding="utf-8")
    assert "kind: PodDisruptionBudget" in pdb_text

    hpa_text = (templates_dir / "hpa.yaml").read_text(encoding="utf-8")
    assert "autoscaling/v2" in hpa_text
    assert "kind: HorizontalPodAutoscaler" in hpa_text

    netpol_text = (templates_dir / "networkpolicy.yaml").read_text(encoding="utf-8")
    assert "default-deny" in netpol_text
    assert "Ingress" in netpol_text and "Egress" in netpol_text
    for port_token in ("53", "4318", "5432", "443"):
        assert port_token in netpol_text

    otel_text = (templates_dir / "otel-collector.yaml").read_text(encoding="utf-8")
    assert "[REDACTED]" in otel_text
    for secret_hdr in ("authorization", "cookie", "x-origin-secret", "stripe-signature"):
        assert secret_hdr in otel_text


def test_gcp_opentofu_zero_idle_and_mock_tests() -> None:
    gcp_dir = REPO_ROOT / "infra" / "gcp"
    for tf_path in sorted(gcp_dir.glob("*.tf")) + sorted((gcp_dir / "tests").glob("*.tftest.hcl")):
        _load_hcl(tf_path)
    _load_hcl(gcp_dir / ".tflint.hcl")

    checkov = _load_yaml(gcp_dir / ".checkov.yaml")
    assert checkov.get("soft-fail") is False or checkov.get("soft_fail") is False

    variables = _var_map(_load_hcl(gcp_dir / "variables.tf"))
    assert "default" not in variables["project_id"], "project_id must never be hardcoded"
    assert variables["enable_ephemeral_gke"]["default"] is False
    assert float(variables["burst_budget_usd"]["default"]) <= 5.0
    assert str(variables["billing_account_id"]["default"]).strip('"') == ""

    main_text = (gcp_dir / "main.tf").read_text(encoding="utf-8")
    assert "min_instance_count = 0" in main_text
    assert 'name           = "h2c"' in main_text
    assert "container_port = 8000" in main_text
    assert "var.enable_ephemeral_gke ? 1 : 0" in main_text

    test_hcl = _load_hcl(gcp_dir / "tests" / "zero_idle.tftest.hcl")
    mocks = test_hcl.get("mock_provider", [])
    assert any(
        k.strip('"') == "google" for m in mocks if isinstance(m, dict) for k in m
    ), "GCP tftest must use mock_provider google"


def test_gcp_benchmark_opentofu_ttl_and_budget() -> None:
    bench_gcp_dir = REPO_ROOT / "infra" / "gcp-benchmark"
    for tf_path in sorted(bench_gcp_dir.glob("*.tf")) + sorted(
        (bench_gcp_dir / "tests").glob("*.tftest.hcl")
    ):
        _load_hcl(tf_path)
    _load_hcl(bench_gcp_dir / ".tflint.hcl")

    checkov = _load_yaml(bench_gcp_dir / ".checkov.yaml")
    assert checkov.get("soft-fail") is False or checkov.get("soft_fail") is False

    variables = _var_map(_load_hcl(bench_gcp_dir / "variables.tf"))
    assert "default" not in variables["project_id"], "project_id must never be hardcoded"
    assert str(variables["subnet_cidr"]["default"]).strip('"') == "10.20.0.0/24"
    assert float(variables["max_budget_usd"]["default"]) == 15.0
    assert int(variables["max_run_duration_seconds"]["default"]) == 10800
    assert variables["enable_billing_budget"]["default"] is False
    assert str(variables["billing_account_id"]["default"]).strip('"') == ""
    assert variables["enable_cloud_run_probe"]["default"] is False

    main_text = (bench_gcp_dir / "main.tf").read_text(encoding="utf-8")
    assert "0.0.0.0/0" not in main_text, "Benchmark firewall must never allow 0.0.0.0/0 ingress"
    assert "35.235.240.0/20" in main_text
    for port in ("8080", "8081", "8082", "8090", "50051", "5432", "6379", "8123", "9092"):
        assert f'"{port}"' in main_text
    assert 'machine_type        = "c3-standard-4"' in main_text
    assert 'machine_type        = "n2-standard-4"' in main_text
    assert 'machine_type        = "e2-standard-4"' in main_text
    assert 'nic_type   = "GVNIC"' in main_text
    assert "enable_nested_virtualization = true" in main_text
    assert 'credit_types_treatment = "EXCLUDE_ALL_CREDITS"' in main_text
    assert 'data "google_project" "this"' in main_text
    assert "data.google_project.this.number" in main_text
    assert "automatic_restart           = false" in main_text
    assert 'on_host_maintenance         = "TERMINATE"' in main_text
    assert 'instance_termination_action = "DELETE"' in main_text
    assert "max_run_duration" in main_text
    assert "var.enable_cloud_run_probe ? 1 : 0" in main_text
    assert "min_instance_count = 0" in main_text
    assert "max_instance_count = 1" in main_text
    assert "cpu_idle          = true" in main_text
    assert 'var.enable_billing_budget && var.billing_account_id != "" ? 1 : 0' in main_text

    for script_name in ("bench-sut.sh", "bench-n2-kvm.sh", "bench-loadgen.sh"):
        script_text = (bench_gcp_dir / "cloud-init" / script_name).read_text(encoding="utf-8")
        assert "shutdown -h +175" in script_text

    test_hcl = _load_hcl(bench_gcp_dir / "tests" / "benchmark_ttl.tftest.hcl")
    mocks = test_hcl.get("mock_provider", [])
    assert any(
        k.strip('"') == "google" for m in mocks if isinstance(m, dict) for k in m
    ), "GCP benchmark tftest must use mock_provider google"


def test_clickhouse_otel_ddl_and_gitattributes() -> None:
    ch_sql = (REPO_ROOT / "contracts" / "clickhouse_otel_sink.sql").read_text(encoding="utf-8")
    assert "CREATE TABLE IF NOT EXISTS actguard_otel_spans" in ch_sql
    assert "ENGINE = MergeTree" in ch_sql
    assert "CREATE MATERIALIZED VIEW IF NOT EXISTS actguard_latency_p95_mv" in ch_sql
    assert "quantileState(0.50)" in ch_sql
    assert "quantileState(0.95)" in ch_sql
    assert "quantileState(0.99)" in ch_sql

    gitattributes = (REPO_ROOT / ".gitattributes").read_text(encoding="utf-8")
    assert "web/public/manifests/* linguist-generated=true" in gitattributes
    assert "web/** linguist-detectable=false" in gitattributes
    assert "edge/** linguist-detectable=false" in gitattributes
    assert "benchmarks/*.js linguist-detectable=false" in gitattributes


def test_aws_opentofu_security_and_mock_tests() -> None:
    aws_dir = REPO_ROOT / "infra" / "aws"
    for tf_path in sorted(aws_dir.glob("*.tf")) + sorted((aws_dir / "tests").glob("*.tftest.hcl")):
        _load_hcl(tf_path)
    _load_hcl(aws_dir / ".tflint.hcl")

    checkov = _load_yaml(aws_dir / ".checkov.yaml")
    assert checkov.get("soft-fail") is False or checkov.get("soft_fail") is False

    variables = _var_map(_load_hcl(aws_dir / "variables.tf"))
    assert variables["enable_nat_gateway"]["default"] is False

    main_text = (aws_dir / "main.tf").read_text(encoding="utf-8")
    assert "publicly_accessible" in main_text and "false" in main_text
    assert "storage_encrypted" in main_text
    assert "iam_database_authentication_enabled" in main_text
    assert "AssumeRoleWithWebIdentity" in main_text
    assert "TLS" in main_text

    test_hcl = _load_hcl(aws_dir / "tests" / "infra_aws.tftest.hcl")
    mocks = test_hcl.get("mock_provider", [])
    assert any(
        k.strip('"') == "aws" for m in mocks if isinstance(m, dict) for k in m
    ), "AWS tftest must use mock_provider aws"
    assert "localstack" not in (aws_dir / "tests" / "infra_aws.tftest.hcl").read_text(
        encoding="utf-8"
    ).lower()


def test_docker_sandbox_supervisor_and_rust_verifier_invariants() -> None:
    docker_dir = REPO_ROOT / "docker"
    dockerfile = (docker_dir / "Dockerfile").read_text(encoding="utf-8")
    assert "golang:1.27-alpine" in dockerfile
    assert "rust:1-slim" in dockerfile
    assert "x86_64-unknown-linux-musl" in dockerfile
    assert "python:3.12-slim" in dockerfile
    assert "CGO_ENABLED=0" in dockerfile
    assert "/usr/local/bin/supervisor" in dockerfile
    assert "/usr/local/bin/veriledger-verify" in dockerfile
    assert "PYTHONDONTWRITEBYTECODE=1" in dockerfile
    assert "MALLOC_ARENA_MAX=2" in dockerfile
    assert "10001" in dockerfile
    assert "EXPOSE 8000" in dockerfile
    assert 'ENTRYPOINT ["/usr/local/bin/supervisor"]' in dockerfile
    assert "AS standalone-ci" in dockerfile
    assert "AS chaos-eval" in dockerfile
    assert "CHDB_DATA_DIR=/tmp/chdb" in dockerfile
    assert "PORT=8080" in dockerfile
    assert "AS render-consolidated" in dockerfile
    assert "ghcr.io/jpili/actguard:latest" in dockerfile
    assert "ghcr.io/jpili/veriledger:latest" in dockerfile
    assert "COPY --chmod=0755 --from=actguard-bin /actguard /actguard" in dockerfile
    assert "COPY --chmod=0755 --from=veriledger-bin /veriledger /veriledger" in dockerfile
    assert "ACTGUARD_VERILEDGER_BIN=/veriledger" in dockerfile
    assert "ACTGUARD_CHAOS_IDLE_TTL=5m" in dockerfile
    assert 'ENTRYPOINT ["/actguard", "serve"]' in dockerfile
    assert "grpcio" in dockerfile and "! pip list | grep -qi grpcio" in dockerfile

    compose = _load_yaml(docker_dir / "docker-compose.yml")
    services = cast(dict[str, Any], compose["services"])
    assert "chaos-engine" in services and "otel-collector" in services
    assert services["chaos-engine"]["build"]["target"] == "standalone-ci"
    assert "8000:8000" in services["chaos-engine"]["ports"]
    assert services["chaos-engine"]["mem_limit"] == "512m"
    assert services["chaos-engine"]["cpus"] == 0.1

    otel_cfg = _load_yaml(docker_dir / "otel-collector-config.yaml")
    assert "attributes/redact" in otel_cfg["processors"]

    go_mod = (docker_dir / "supervisor" / "go.mod").read_text(encoding="utf-8")
    assert "go 1.27" in go_mod

    main_go = (docker_dir / "supervisor" / "main.go").read_text(encoding="utf-8")
    assert 'defaultPort            = "8000"' in main_go
    assert 'defaultInternalPort    = "8082"' in main_go
    assert '"--workers", "1"' in main_go
    assert '"--loop", "uvloop"' in main_go
    assert '"/healthz"' in main_go
    assert '"/readyz"' in main_go
    assert '"/chaos/fault"' in main_go
    assert "StatusServiceUnavailable" in main_go
    assert '"/v1/"' in main_go
    assert '"/actguard.v1.ChaosService/"' in main_go
    assert "warming_up" in main_go
    assert "syscall.SIGTERM" in main_go and "syscall.SIGCHLD" in main_go
    assert "Wait4" in main_go
    assert "ACTGUARD_IDLE_REAP_SECONDS" in main_go and "startIdleReaper" in main_go

    cargo_toml = (docker_dir / "verifier" / "Cargo.toml").read_text(encoding="utf-8")
    assert 'sha2 =' in cargo_toml
    assert 'serde =' in cargo_toml
    assert 'serde_json =' in cargo_toml
    for forbidden_ffi in ("openssl", "ring", "libc", "sqlite"):
        assert forbidden_ffi not in cargo_toml.lower()

    main_rs = (docker_dir / "verifier" / "src" / "main.rs").read_text(encoding="utf-8")
    assert "sha256:0000000000000000000000000000000000000000000000000000000000000000" in main_rs
    assert "#[cfg(test)]" in main_rs
    # Verify CanonicalPayload field declaration order matches contracts/veriledger.v1.json
    veriledger = json.loads(
        (REPO_ROOT / "contracts" / "veriledger.v1.json").read_text(encoding="utf-8")
    )
    sorted_fields = veriledger["x-canonical-hash-chain"]["sorted_fields"]
    last_pos = -1
    payload_section = main_rs.split("struct CanonicalPayload", 1)[1].split("}", 1)[0]
    for field in sorted_fields:
        pos = payload_section.find(f"{field}:")
        assert pos > last_pos, f"Rust CanonicalPayload field order mismatch at {field}"
        last_pos = pos


def test_benchmarks_and_github_ci_workflow() -> None:
    bench_dir = REPO_ROOT / "benchmarks"
    for fname in ("bench_local.py", "k6-chaos-load.js", "k6-kind-pod-kill.js", "README.md"):
        assert (bench_dir / fname).is_file(), f"Missing benchmark artifact: {fname}"

    presets_raw = json.loads(
        (REPO_ROOT / "contracts" / "presets.v1.json").read_text(encoding="utf-8")
    )
    preset_ids = [item["preset_id"] for item in presets_raw["presets"]]
    bench_py = (bench_dir / "bench_local.py").read_text(encoding="utf-8")
    k6_load = (bench_dir / "k6-chaos-load.js").read_text(encoding="utf-8")
    for pid in preset_ids:
        assert pid in bench_py, f"bench_local.py missing preset {pid}"
        assert pid in k6_load, f"k6-chaos-load.js missing preset {pid}"

    ci_path = REPO_ROOT / ".github" / "workflows" / "ci.yml"
    ci = _load_yaml(ci_path)
    ci_keys: set[object] = set(ci.keys())
    assert "on" in ci_keys or True in ci_keys
    jobs = cast(dict[str, Any], ci["jobs"])
    expected_jobs = (
        "python-engine",
        "web-edge",
        "design-system-verify",
        "iac-validate",
        "container-soak",
        "kind-chaos",
        "security-gitleaks",
    )
    for job_name in expected_jobs:
        assert job_name in jobs, f"CI workflow missing job: {job_name}"

    ci_text = ci_path.read_text(encoding="utf-8")
    assert "continue-on-error" not in ci_text, "CI workflow must not mask failures"
    required_tokens = (
        "trivy-action@v0.36.0",
        "gitleaks-action@v2.3.9",
        "--target standalone-ci",
        "--target chaos-eval",
        "512m",
        "0.1",
        "kind",
        "tofu test",
        "infra/gcp-benchmark",
        "checkov",
        "gitleaks",
        "veriledger-verify",
    )
    for token in required_tokens:
        assert token in ci_text, f"CI workflow missing required check token: {token}"


def test_edge_wrangler_and_docs_hygiene() -> None:
    wrangler_raw = (REPO_ROOT / "edge" / "wrangler.jsonc").read_text(encoding="utf-8")
    stripped = "\n".join(
        line for line in wrangler_raw.splitlines() if not line.lstrip().startswith("//")
    )
    wrangler = json.loads(stripped)
    assert "crons" not in wrangler.get("triggers", {}), "Duplicate cron trigger in wrangler.jsonc"
    engine_var = str(wrangler.get("vars", {}).get("ENGINE_BASE_URL", ""))
    assert "127.0.0.1" not in engine_var and "localhost" not in engine_var

    product_text = (REPO_ROOT / "PRODUCT.md").read_text(encoding="utf-8")
    design_text = (REPO_ROOT / "DESIGN.md").read_text(encoding="utf-8")
    assert "<!--" not in product_text
    assert not design_text.startswith("---\n")
