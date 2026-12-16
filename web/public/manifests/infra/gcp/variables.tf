variable "project_id" {
  type        = string
  description = "GCP project ID supplied at plan/apply time; never hardcoded in source control."

  validation {
    condition     = length(trimspace(var.project_id)) > 0
    error_message = "project_id must be a non-empty GCP project identifier."
  }
}

variable "region" {
  type        = string
  description = "Primary GCP region for Cloud Run v2, Artifact Registry, and optional ephemeral GKE."
  default     = "us-central1"
}

variable "environment" {
  type        = string
  description = "Deployment environment tag."
  default     = "demo"
}

variable "container_image" {
  type        = string
  description = "Container image URI for the ActGuard chaos engine."
  default     = "ghcr.io/jpili/actguard-infra-chaos:0.1.0"
}

variable "enable_ephemeral_gke" {
  type        = bool
  description = "Opt-in gate for ephemeral Spot GKE Autopilot bursts. Defaults to false for $0.00/mo steady-state."
  default     = false
}

variable "burst_ttl_hours" {
  type        = number
  description = "Maximum lifetime in hours for an ephemeral Spot GKE burst (1..4 hours)."
  default     = 2

  validation {
    condition     = var.burst_ttl_hours >= 1 && var.burst_ttl_hours <= 4 && floor(var.burst_ttl_hours) == var.burst_ttl_hours
    error_message = "burst_ttl_hours must be an integer between 1 and 4."
  }
}

variable "burst_budget_usd" {
  type        = number
  description = "Hard USD budget ceiling for ephemeral burst tests (default $5.00, hard cap <= $8.00)."
  default     = 5.0

  validation {
    condition     = var.burst_budget_usd > 0 && var.burst_budget_usd <= 8.0
    error_message = "burst_budget_usd must be > 0 and <= 8.0 USD."
  }
}

variable "billing_account_id" {
  type        = string
  description = "Optional GCP billing account ID for budget alerts; never hardcoded."
  default     = ""
}
