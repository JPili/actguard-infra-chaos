mock_provider "google" {}

variables {
  project_id = "actguard-mock-project"
  region     = "us-central1"
}

run "zero_idle_default" {
  command = plan

  assert {
    condition     = var.enable_ephemeral_gke == false
    error_message = "enable_ephemeral_gke must default to false for $0.00/mo steady-state."
  }

  assert {
    condition     = length(google_container_cluster.ephemeral_spot_gke) == 0
    error_message = "Zero GKE clusters may exist in default steady-state."
  }

  assert {
    condition     = length(google_billing_budget.ephemeral_burst) == 0
    error_message = "Billing budget resource should not be created when billing_account_id is empty."
  }

  assert {
    condition     = google_cloud_run_v2_service.chaos_engine.template[0].scaling[0].min_instance_count == 0 && google_cloud_run_v2_service.chaos_engine.template[0].scaling[0].max_instance_count <= 2 && google_cloud_run_v2_service.chaos_engine.template[0].containers[0].resources[0].cpu_idle == true
    error_message = "Cloud Run v2 must enforce min_instance_count=0, max_instance_count<=2, and cpu_idle=true (CPU throttling) for $0.00/mo steady-state."
  }

  assert {
    condition     = google_cloud_run_v2_service.chaos_engine.template[0].containers[0].ports[0].name == "h2c" && google_cloud_run_v2_service.chaos_engine.template[0].containers[0].ports[0].container_port == 8000
    error_message = "Cloud Run v2 must expose HTTP/2 h2c on container_port 8000."
  }

  assert {
    condition     = output.spot_workload_profile.steady_state_cost == 0.0 && output.spot_workload_profile.burst_budget_usd <= 8.0
    error_message = "Steady-state cost must be $0.00 and burst budget must stay <= $8.00."
  }
}

run "ephemeral_gke_burst_enabled" {
  command = plan

  variables {
    enable_ephemeral_gke = true
    burst_ttl_hours      = 2
    burst_budget_usd     = 5.0
  }

  assert {
    condition     = length(google_container_cluster.ephemeral_spot_gke) == 1
    error_message = "Spot GKE Autopilot cluster should be planned when enable_ephemeral_gke = true."
  }

  assert {
    condition     = google_container_cluster.ephemeral_spot_gke[0].enable_autopilot == true
    error_message = "Ephemeral GKE cluster must use Autopilot mode."
  }

  assert {
    condition     = output.spot_workload_profile.burst_ttl_hours <= 4 && output.spot_workload_profile.burst_budget_usd <= 8.0
    error_message = "Ephemeral GKE burst must respect <= 4h TTL and <= $8.00 cap."
  }
}
