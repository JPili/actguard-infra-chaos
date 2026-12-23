mock_provider "google" {
  mock_data "google_project" {
    defaults = {
      number = "123456789012"
    }
  }
}

variables {
  project_id = "actguard-bench-mock"
  region     = "us-central1"
  zone       = "us-central1-a"
}

run "benchmark_defaults_ttl_and_budget" {
  command = plan

  assert {
    condition     = var.max_run_duration_seconds <= 10800
    error_message = "max_run_duration_seconds must stay <= 10800 (3h)."
  }

  assert {
    condition     = var.max_budget_usd <= 20.0
    error_message = "max_budget_usd must stay <= 20.0 USD."
  }

  assert {
    condition     = var.enable_cloud_run_probe == false
    error_message = "enable_cloud_run_probe must default to false."
  }

  assert {
    condition     = var.enable_billing_budget == false
    error_message = "enable_billing_budget must default to false so CI plans work without billingbudgets API."
  }

  assert {
    condition     = length(google_cloud_run_v2_service.probe) == 0 && length(google_artifact_registry_repository.probe) == 0
    error_message = "Cloud Run probe resources must not be planned when enable_cloud_run_probe = false."
  }

  assert {
    condition     = length(google_billing_budget.benchmark_cap) == 0
    error_message = "Billing budget resource must not be planned when enable_billing_budget = false."
  }

  assert {
    condition = (
      google_compute_instance.bench_c3.machine_type == "c3-standard-4" &&
      google_compute_instance.bench_c3.network_interface[0].nic_type == "GVNIC" &&
      google_compute_instance.bench_c3.boot_disk[0].auto_delete == true &&
      google_compute_instance.bench_c3.boot_disk[0].initialize_params[0].type == "pd-balanced" &&
      google_compute_instance.bench_c3.boot_disk[0].initialize_params[0].size == 50
    )
    error_message = "bench-c3 must use c3-standard-4 with GVNIC and 50 GB auto_delete pd-balanced boot disk."
  }

  assert {
    condition = (
      google_compute_instance.bench_n2_kvm.machine_type == "n2-standard-4" &&
      google_compute_instance.bench_n2_kvm.advanced_machine_features[0].enable_nested_virtualization == true &&
      google_compute_instance.bench_n2_kvm.boot_disk[0].auto_delete == true &&
      google_compute_instance.bench_n2_kvm.boot_disk[0].initialize_params[0].size == 50
    )
    error_message = "bench-n2-kvm must use n2-standard-4 with enable_nested_virtualization=true and 50 GB boot disk."
  }

  assert {
    condition = (
      google_compute_instance.bench_e2_load.machine_type == "e2-standard-4" &&
      google_compute_instance.bench_e2_load.boot_disk[0].auto_delete == true &&
      google_compute_instance.bench_e2_load.boot_disk[0].initialize_params[0].size == 30
    )
    error_message = "bench-e2-load must use e2-standard-4 with 30 GB pd-balanced boot disk."
  }

  assert {
    condition = (
      google_compute_instance.bench_c3.scheduling[0].automatic_restart == false &&
      google_compute_instance.bench_c3.scheduling[0].on_host_maintenance == "TERMINATE" &&
      google_compute_instance.bench_c3.scheduling[0].instance_termination_action == "DELETE" &&
      google_compute_instance.bench_c3.scheduling[0].max_run_duration[0].seconds <= 10800
    )
    error_message = "bench-c3 must enforce automatic_restart=false, on_host_maintenance=TERMINATE, instance_termination_action=DELETE, and max_run_duration<=10800."
  }

  assert {
    condition = (
      google_compute_instance.bench_n2_kvm.scheduling[0].automatic_restart == false &&
      google_compute_instance.bench_n2_kvm.scheduling[0].on_host_maintenance == "TERMINATE" &&
      google_compute_instance.bench_n2_kvm.scheduling[0].instance_termination_action == "DELETE" &&
      google_compute_instance.bench_n2_kvm.scheduling[0].max_run_duration[0].seconds <= 10800
    )
    error_message = "bench-n2-kvm must enforce automatic_restart=false, on_host_maintenance=TERMINATE, instance_termination_action=DELETE, and max_run_duration<=10800."
  }

  assert {
    condition = (
      google_compute_instance.bench_e2_load.scheduling[0].automatic_restart == false &&
      google_compute_instance.bench_e2_load.scheduling[0].on_host_maintenance == "TERMINATE" &&
      google_compute_instance.bench_e2_load.scheduling[0].instance_termination_action == "DELETE" &&
      google_compute_instance.bench_e2_load.scheduling[0].max_run_duration[0].seconds <= 10800
    )
    error_message = "bench-e2-load must enforce automatic_restart=false, on_host_maintenance=TERMINATE, instance_termination_action=DELETE, and max_run_duration<=10800."
  }

  assert {
    condition     = !contains(google_compute_firewall.bench_internal.source_ranges, "0.0.0.0/0") && !contains(google_compute_firewall.bench_iap_ssh.source_ranges, "0.0.0.0/0")
    error_message = "Benchmark firewall rules must never allow 0.0.0.0/0 ingress."
  }
}

run "cloud_run_probe_scale_to_zero" {
  command = plan

  variables {
    enable_cloud_run_probe = true
  }

  assert {
    condition     = length(google_artifact_registry_repository.probe) == 1 && length(google_cloud_run_v2_service.probe) == 1
    error_message = "Artifact Registry and Cloud Run probe must be planned when enable_cloud_run_probe = true."
  }

  assert {
    condition = (
      google_cloud_run_v2_service.probe[0].template[0].scaling[0].min_instance_count == 0 &&
      google_cloud_run_v2_service.probe[0].template[0].scaling[0].max_instance_count == 1 &&
      google_cloud_run_v2_service.probe[0].template[0].containers[0].resources[0].cpu_idle == true
    )
    error_message = "Optional Cloud Run probe must enforce min_instance_count=0, max_instance_count=1, and cpu_idle=true."
  }
}

run "billing_budget_guardrail_enabled" {
  command = plan

  variables {
    enable_billing_budget = true
    billing_account_id    = "000000-000000-000000"
    max_budget_usd        = 15.0
  }

  assert {
    condition     = length(google_billing_budget.benchmark_cap) == 1
    error_message = "Billing budget resource must be planned when enable_billing_budget = true and billing_account_id is set."
  }

  assert {
    condition = (
      google_billing_budget.benchmark_cap[0].budget_filter[0].credit_types_treatment == "EXCLUDE_ALL_CREDITS" &&
      contains(google_billing_budget.benchmark_cap[0].budget_filter[0].projects, "projects/123456789012")
    )
    error_message = "Billing budget must scope to numeric project number and exclude all credits."
  }

  assert {
    condition     = tonumber(google_billing_budget.benchmark_cap[0].amount[0].specified_amount[0].units) <= 20
    error_message = "Billing budget ceiling must not exceed 20 USD."
  }
}

run "reject_excessive_budget" {
  command = plan

  variables {
    max_budget_usd = 25.0
  }

  expect_failures = [
    var.max_budget_usd,
  ]
}

run "reject_excessive_ttl" {
  command = plan

  variables {
    max_run_duration_seconds = 14400
  }

  expect_failures = [
    var.max_run_duration_seconds,
  ]
}
