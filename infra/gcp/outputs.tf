output "cloud_run_service_name" {
  description = "Deployed Cloud Run v2 service name."
  value       = google_cloud_run_v2_service.chaos_engine.name
}

output "cloud_run_uri" {
  description = "Cloud Run v2 HTTPS endpoint URI."
  value       = google_cloud_run_v2_service.chaos_engine.uri
}

output "artifact_registry_repository" {
  description = "Artifact Registry Docker repository ID."
  value       = google_artifact_registry_repository.actguard.repository_id
}

output "trace_service_account_email" {
  description = "Least-privilege service account email bound to roles/cloudtrace.agent."
  value       = google_service_account.chaos_runner.email
}

output "ephemeral_gke_cluster_name" {
  description = "Ephemeral Spot GKE Autopilot cluster name, or null when disabled."
  value       = var.enable_ephemeral_gke ? google_container_cluster.ephemeral_spot_gke[0].name : null
}

output "spot_workload_profile" {
  description = "Bounded Spot GKE Autopilot pod profile and TTL/budget guardrails."
  value = {
    enabled           = var.enable_ephemeral_gke
    enable_spot       = true
    cpu_request       = "0.25"
    memory_request    = "512Mi"
    burst_ttl_hours   = var.burst_ttl_hours
    burst_budget_usd  = var.burst_budget_usd
    hard_cap_usd      = local.burst_budget_hard_cap_usd
    steady_state_cost = local.steady_state_monthly_cost_usd
  }
}
