output "vpc_network_name" {
  description = "Dedicated ephemeral VPC network name."
  value       = google_compute_network.bench.name
}

output "subnet_cidr" {
  description = "Private IPv4 CIDR assigned to the isolated benchmark subnet."
  value       = google_compute_subnetwork.bench.ip_cidr_range
}

output "bench_c3_instance_name" {
  description = "Sapphire Rapids SUT Compute Engine instance name."
  value       = google_compute_instance.bench_c3.name
}

output "bench_c3_internal_ip" {
  description = "Internal VPC IPv4 address of bench-c3."
  value       = google_compute_instance.bench_c3.network_interface[0].network_ip
}

output "bench_n2_kvm_instance_name" {
  description = "Ice Lake nested-KVM Compute Engine instance name."
  value       = google_compute_instance.bench_n2_kvm.name
}

output "bench_n2_kvm_internal_ip" {
  description = "Internal VPC IPv4 address of bench-n2-kvm."
  value       = google_compute_instance.bench_n2_kvm.network_interface[0].network_ip
}

output "bench_e2_load_instance_name" {
  description = "Dedicated load-generator Compute Engine instance name."
  value       = google_compute_instance.bench_e2_load.name
}

output "bench_e2_load_internal_ip" {
  description = "Internal VPC IPv4 address of bench-e2-load."
  value       = google_compute_instance.bench_e2_load.network_interface[0].network_ip
}

output "benchmark_service_account_email" {
  description = "Least-privilege service account email bound to ephemeral benchmark instances."
  value       = google_service_account.bench_runner.email
}

output "probe_artifact_registry_repository" {
  description = "Temporary Artifact Registry repository ID for Cloud Run probe, or null when disabled."
  value       = var.enable_cloud_run_probe ? google_artifact_registry_repository.probe[0].repository_id : null
}

output "probe_cloud_run_uri" {
  description = "Temporary Cloud Run v2 cold-start probe URI, or null when disabled."
  value       = var.enable_cloud_run_probe ? google_cloud_run_v2_service.probe[0].uri : null
}

output "benchmark_guardrails" {
  description = "Enforced TTL, budget cap, and optional probe guardrail settings."
  value = {
    max_run_duration_seconds = var.max_run_duration_seconds
    hard_ttl_seconds         = local.max_ttl_seconds
    max_budget_usd           = var.max_budget_usd
    hard_budget_cap_usd      = local.max_budget_hard_cap_usd
    enable_cloud_run_probe   = var.enable_cloud_run_probe
    enable_billing_budget    = var.enable_billing_budget
  }
}
