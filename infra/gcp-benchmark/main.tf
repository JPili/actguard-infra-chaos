locals {
  max_budget_hard_cap_usd = 20.0
  max_ttl_seconds         = 10800

  common_labels = {
    app         = "actguard"
    purpose     = "ephemeral-benchmark"
    environment = var.environment
    managed_by  = "opentofu"
  }
}

data "google_project" "this" {
  project_id = var.project_id
}

# ------------------------------------------------------------------------------
# Dedicated Ephemeral VPC, Subnet & Least-Privilege Service Account
# ------------------------------------------------------------------------------

resource "google_compute_network" "bench" {
  project                 = var.project_id
  name                    = "actguard-bench-vpc"
  auto_create_subnetworks = false
  routing_mode            = "REGIONAL"
}

resource "google_compute_subnetwork" "bench" {
  #checkov:skip=CKV_GCP_26:VPC Flow Logs omitted on ephemeral <= 3h benchmark subnet to avoid Cloud Logging ingestion charges
  #checkov:skip=CKV_GCP_76:IPv4-only ephemeral benchmark subnet omits IPv6 Private Google Access
  project                  = var.project_id
  name                     = "actguard-bench-subnet"
  region                   = var.region
  network                  = google_compute_network.bench.id
  ip_cidr_range            = var.subnet_cidr
  private_ip_google_access = true
  stack_type               = "IPV4_ONLY"
}

resource "google_compute_firewall" "bench_internal" {
  project     = var.project_id
  name        = "actguard-bench-internal-sut"
  description = "Allow bench-e2-load -> bench-c3/bench-n2-kvm traffic strictly within 10.20.0.0/24 on benchmark service ports"
  network     = google_compute_network.bench.id
  direction   = "INGRESS"
  priority    = 1000

  allow {
    protocol = "tcp"
    ports    = ["8080", "8081", "8082", "8090", "50051", "5432", "6379", "8123", "9092"]
  }

  source_ranges = [var.subnet_cidr]
  target_tags   = ["bench-sut"]
}

resource "google_compute_firewall" "bench_iap_ssh" {
  project     = var.project_id
  name        = "actguard-bench-iap-ssh"
  description = "Allow SSH strictly via GCP Identity-Aware Proxy (35.235.240.0/20) for report retrieval"
  network     = google_compute_network.bench.id
  direction   = "INGRESS"
  priority    = 1000

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }

  source_ranges = ["35.235.240.0/20"]
  target_tags   = ["bench-sut", "bench-loadgen"]
}

resource "google_service_account" "bench_runner" {
  project      = var.project_id
  account_id   = "actguard-bench-runner"
  display_name = "ActGuard Ephemeral Benchmark Runner"
}

# ------------------------------------------------------------------------------
# Ephemeral 3-Node Multi-Silicon On-Demand Topology (12 vCPU <= 32, Auto-DELETE <= 3h)
# ------------------------------------------------------------------------------

resource "google_compute_instance" "bench_c3" {
  #checkov:skip=CKV_GCP_37:Uses Google-managed boot disk encryption for ephemeral <= 3h benchmark VM without paid CSEK/KMS
  #checkov:skip=CKV_GCP_38:Uses Google-managed boot disk encryption for ephemeral <= 3h benchmark VM without paid CSEK/KMS
  #checkov:skip=CKV_GCP_40:Ephemeral external IP avoids paid Cloud NAT router charges during <= 3h benchmark run; firewall blocks all external service ingress
  project             = var.project_id
  name                = "bench-c3"
  machine_type        = "c3-standard-4"
  zone                = var.zone
  tags                = ["bench-sut"]
  can_ip_forward      = false
  deletion_protection = false
  labels              = local.common_labels

  boot_disk {
    auto_delete = true

    initialize_params {
      image = "debian-cloud/debian-12"
      size  = 50
      type  = "pd-balanced"
    }
  }

  network_interface {
    subnetwork = google_compute_subnetwork.bench.id
    nic_type   = "GVNIC"

    access_config {
      network_tier = "STANDARD"
    }
  }

  scheduling {
    automatic_restart           = false
    on_host_maintenance         = "TERMINATE"
    instance_termination_action = "DELETE"

    max_run_duration {
      seconds = var.max_run_duration_seconds
    }
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  service_account {
    email = google_service_account.bench_runner.email
    scopes = [
      "https://www.googleapis.com/auth/logging.write",
      "https://www.googleapis.com/auth/monitoring.write",
    ]
  }

  metadata = {
    enable-oslogin         = "true"
    block-project-ssh-keys = "true"
    serial-port-enable     = "false"
  }

  metadata_startup_script = file("${path.module}/cloud-init/bench-sut.sh")
}

resource "google_compute_instance" "bench_n2_kvm" {
  #checkov:skip=CKV_GCP_37:Uses Google-managed boot disk encryption for ephemeral <= 3h benchmark VM without paid CSEK/KMS
  #checkov:skip=CKV_GCP_38:Uses Google-managed boot disk encryption for ephemeral <= 3h benchmark VM without paid CSEK/KMS
  #checkov:skip=CKV_GCP_40:Ephemeral external IP avoids paid Cloud NAT router charges during <= 3h benchmark run; firewall blocks all external service ingress
  project             = var.project_id
  name                = "bench-n2-kvm"
  machine_type        = "n2-standard-4"
  zone                = var.zone
  tags                = ["bench-sut", "bench-kvm"]
  can_ip_forward      = false
  deletion_protection = false
  labels              = local.common_labels

  advanced_machine_features {
    enable_nested_virtualization = true
  }

  boot_disk {
    auto_delete = true

    initialize_params {
      image = "debian-cloud/debian-12"
      size  = 50
      type  = "pd-balanced"
    }
  }

  network_interface {
    subnetwork = google_compute_subnetwork.bench.id

    access_config {
      network_tier = "STANDARD"
    }
  }

  scheduling {
    automatic_restart           = false
    on_host_maintenance         = "TERMINATE"
    instance_termination_action = "DELETE"

    max_run_duration {
      seconds = var.max_run_duration_seconds
    }
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  service_account {
    email = google_service_account.bench_runner.email
    scopes = [
      "https://www.googleapis.com/auth/logging.write",
      "https://www.googleapis.com/auth/monitoring.write",
    ]
  }

  metadata = {
    enable-oslogin         = "true"
    block-project-ssh-keys = "true"
    serial-port-enable     = "false"
  }

  metadata_startup_script = file("${path.module}/cloud-init/bench-n2-kvm.sh")
}

resource "google_compute_instance" "bench_e2_load" {
  #checkov:skip=CKV_GCP_37:Uses Google-managed boot disk encryption for ephemeral <= 3h benchmark VM without paid CSEK/KMS
  #checkov:skip=CKV_GCP_38:Uses Google-managed boot disk encryption for ephemeral <= 3h benchmark VM without paid CSEK/KMS
  #checkov:skip=CKV_GCP_40:Ephemeral external IP avoids paid Cloud NAT router charges during <= 3h benchmark run; firewall blocks all external service ingress
  project             = var.project_id
  name                = "bench-e2-load"
  machine_type        = "e2-standard-4"
  zone                = var.zone
  tags                = ["bench-loadgen"]
  can_ip_forward      = false
  deletion_protection = false
  labels              = local.common_labels

  boot_disk {
    auto_delete = true

    initialize_params {
      image = "debian-cloud/debian-12"
      size  = 30
      type  = "pd-balanced"
    }
  }

  network_interface {
    subnetwork = google_compute_subnetwork.bench.id

    access_config {
      network_tier = "STANDARD"
    }
  }

  scheduling {
    automatic_restart           = false
    on_host_maintenance         = "TERMINATE"
    instance_termination_action = "DELETE"

    max_run_duration {
      seconds = var.max_run_duration_seconds
    }
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  service_account {
    email = google_service_account.bench_runner.email
    scopes = [
      "https://www.googleapis.com/auth/logging.write",
      "https://www.googleapis.com/auth/monitoring.write",
    ]
  }

  metadata = {
    enable-oslogin         = "true"
    block-project-ssh-keys = "true"
    serial-port-enable     = "false"
  }

  metadata_startup_script = file("${path.module}/cloud-init/bench-loadgen.sh")
}

# ------------------------------------------------------------------------------
# Optional Scale-to-Zero Cloud Run v2 Probe (Opt-In, Destroyed in tofu destroy)
# ------------------------------------------------------------------------------

resource "google_artifact_registry_repository" "probe" {
  #checkov:skip=CKV_GCP_84:Use Google-managed encryption on temporary benchmark Artifact Registry repository without paid Cloud KMS key rings
  count         = var.enable_cloud_run_probe ? 1 : 0
  project       = var.project_id
  location      = var.region
  repository_id = "actguard-bench-probe"
  description   = "Temporary benchmark mirror for optional Cloud Run cold-start probe (destroyed post-benchmark)"
  format        = "DOCKER"
  labels        = local.common_labels

  cleanup_policy_dry_run = false

  cleanup_policies {
    id     = "keep-single-probe"
    action = "KEEP"

    most_recent_versions {
      keep_count = 1
    }
  }
}

resource "google_cloud_run_v2_service" "probe" {
  #checkov:skip=CKV_GCP_102:Temporary scale-to-zero cold-start probe invoked with authenticated OIDC token without paid External ALB
  #checkov:skip=CKV_GCP_95:Use Google-managed encryption on temporary benchmark Cloud Run probe without Cloud KMS fees
  #checkov:skip=CKV_GCP_96:Omit Serverless VPC Access connector to avoid idle NAT/connector charges
  count               = var.enable_cloud_run_probe ? 1 : 0
  project             = var.project_id
  name                = "actguard-bench-probe"
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = false
  labels              = local.common_labels

  template {
    service_account                  = google_service_account.bench_runner.email
    max_instance_request_concurrency = 10
    timeout                          = "30s"

    scaling {
      min_instance_count = 0
      max_instance_count = 1
    }

    containers {
      image = var.probe_container_image

      ports {
        name           = "h2c"
        container_port = 8000
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        cpu_idle          = true
        startup_cpu_boost = true
      }
    }
  }
}

# ------------------------------------------------------------------------------
# Optional Billing Budget Guardrail (Enabled when billingbudgets API is active)
# ------------------------------------------------------------------------------

resource "google_billing_budget" "benchmark_cap" {
  count           = var.enable_billing_budget && var.billing_account_id != "" ? 1 : 0
  billing_account = var.billing_account_id
  display_name    = "actguard-ephemeral-benchmark-cap"

  budget_filter {
    projects               = ["projects/${data.google_project.this.number}"]
    credit_types_treatment = "EXCLUDE_ALL_CREDITS"
  }

  amount {
    specified_amount {
      currency_code = "USD"
      units         = tostring(floor(var.max_budget_usd))
    }
  }

  threshold_rules {
    threshold_percent = 0.5
  }

  threshold_rules {
    threshold_percent = 0.8
  }

  threshold_rules {
    threshold_percent = 1.0
  }
}
