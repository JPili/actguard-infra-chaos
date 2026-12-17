locals {
  steady_state_monthly_cost_usd = 0.0
  burst_budget_hard_cap_usd     = 8.0

  common_labels = {
    app         = "actguard"
    environment = var.environment
    managed_by  = "opentofu"
  }
}

resource "google_artifact_registry_repository" "actguard" {
  #checkov:skip=CKV_GCP_84:Use Google-managed encryption to preserve $0.00/mo steady-state without paid Cloud KMS key rings
  project       = var.project_id
  location      = var.region
  repository_id = "actguard-images"
  description   = "ActGuard chaos-engine container images"
  format        = "DOCKER"
  labels        = local.common_labels

  cleanup_policy_dry_run = false

  cleanup_policies {
    id     = "keep-recent-images"
    action = "KEEP"

    most_recent_versions {
      keep_count = 3
    }
  }
}

resource "google_service_account" "chaos_runner" {
  project      = var.project_id
  account_id   = "actguard-chaos-runner"
  display_name = "ActGuard Chaos Engine Runner"
}

resource "google_project_iam_member" "cloud_trace_agent" {
  project = var.project_id
  role    = "roles/cloudtrace.agent"
  member  = "serviceAccount:${google_service_account.chaos_runner.email}"
}

resource "google_project_iam_member" "artifact_registry_reader" {
  project = var.project_id
  role    = "roles/artifactregistry.reader"
  member  = "serviceAccount:${google_service_account.chaos_runner.email}"
}

resource "google_cloud_run_v2_service" "chaos_engine" {
  #checkov:skip=CKV_GCP_102:Cloudflare Edge Gateway authenticates requests via X-Origin-Secret without a paid External ALB
  #checkov:skip=CKV_GCP_95:Use Google-managed encryption to preserve $0.00/mo steady-state without Cloud KMS fees
  #checkov:skip=CKV_GCP_96:Omit Serverless VPC Access connector to avoid idle NAT/connector charges
  project             = var.project_id
  name                = "actguard-chaos-engine"
  location            = var.region
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = false
  labels              = local.common_labels

  template {
    service_account                  = google_service_account.chaos_runner.email
    max_instance_request_concurrency = 20
    timeout                          = "30s"

    scaling {
      min_instance_count = 0
      max_instance_count = 2
    }

    containers {
      image = var.container_image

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

      env {
        name  = "MALLOC_ARENA_MAX"
        value = "2"
      }

      env {
        name  = "GOMEMLIMIT"
        value = "140MiB"
      }

      env {
        name  = "GOGC"
        value = "50"
      }

      env {
        name  = "INTERNAL_PORT"
        value = "8082"
      }

      env {
        name  = "VERILEDGER_GRPC_ADDR"
        value = "127.0.0.1:50051"
      }

      env {
        name  = "PYTHONDONTWRITEBYTECODE"
        value = "1"
      }

      env {
        name  = "RING_BUFFER_MAX"
        value = "5000"
      }

      env {
        name  = "OTEL_SERVICE_NAME"
        value = "chaos-engine"
      }

      startup_probe {
        initial_delay_seconds = 1
        timeout_seconds       = 2
        period_seconds        = 3
        failure_threshold     = 3

        http_get {
          path = "/readyz"
          port = 8000
        }
      }

      liveness_probe {
        initial_delay_seconds = 5
        timeout_seconds       = 2
        period_seconds        = 10
        failure_threshold     = 3

        http_get {
          path = "/healthz"
          port = 8000
        }
      }
    }
  }
}

# Strictly gated Spot GKE Autopilot burst cluster (0 resources created by default).
# Zero Cloud SQL, Cloud NAT, External ALB, or GCE VMs exist when enable_ephemeral_gke = false.
resource "google_container_cluster" "ephemeral_spot_gke" {
  #checkov:skip=CKV_GCP_12:GKE Autopilot enables Dataplane V2 network policy natively
  #checkov:skip=CKV_GCP_13:Client certificate authentication is disabled by default on GKE Autopilot
  #checkov:skip=CKV_GCP_19:Cloud Run steady-state and Autopilot defaults omit legacy basic auth
  #checkov:skip=CKV_GCP_20:Authorized networks restricted to RFC1918 block; ephemeral <= 4h burst avoids paid bastion/NAT
  #checkov:skip=CKV_GCP_24:PodSecurityPolicy removed in K8s 1.25+; Autopilot enforces Pod Security Standards
  #checkov:skip=CKV_GCP_25:Autopilot manages intranode visibility via Dataplane V2
  #checkov:skip=CKV_GCP_61:Extra Cloud Logging export sinks omitted for ephemeral <= 4h burst
  #checkov:skip=CKV_GCP_65:Autopilot manages RBAC and Workload Identity natively
  #checkov:skip=CKV_GCP_66:Autopilot uses Google-managed encryption without paid Cloud KMS keys
  #checkov:skip=CKV_GCP_67:Autopilot manages Shielded GKE Nodes and COS_CONTAINERD automatically
  #checkov:skip=CKV_GCP_68:Autopilot enables node auto-upgrade automatically
  #checkov:skip=CKV_GCP_69:Autopilot enforces GKE metadata concealment automatically
  #checkov:skip=CKV_GCP_70:Autopilot disables legacy GCE metadata API automatically
  count               = var.enable_ephemeral_gke ? 1 : 0
  project             = var.project_id
  name                = "actguard-ephemeral-spot"
  location            = var.region
  enable_autopilot    = true
  deletion_protection = false

  resource_labels = merge(local.common_labels, {
    ephemeral_burst    = "true"
    enable_spot        = "true"
    spot_workload_hint = "0_25vcpu-512mib"
    burst_ttl_hours    = tostring(var.burst_ttl_hours)
  })

  release_channel {
    channel = "REGULAR"
  }

  ip_allocation_policy {}

  workload_identity_config {
    workload_pool = "${var.project_id}.svc.id.goog"
  }

  private_cluster_config {
    enable_private_nodes    = true
    enable_private_endpoint = false
    master_ipv4_cidr_block  = "172.16.0.0/28"
  }

  master_authorized_networks_config {
    cidr_blocks {
      cidr_block   = "10.0.0.0/8"
      display_name = "internal-ops"
    }
  }
}

resource "google_billing_budget" "ephemeral_burst" {
  count           = var.billing_account_id != "" ? 1 : 0
  billing_account = var.billing_account_id
  display_name    = "actguard-ephemeral-burst-cap"

  budget_filter {
    projects = ["projects/${var.project_id}"]
  }

  amount {
    specified_amount {
      currency_code = "USD"
      units         = tostring(floor(var.burst_budget_usd))
    }
  }

  threshold_rules {
    threshold_percent = 0.8
  }

  threshold_rules {
    threshold_percent = 1.0
  }
}
