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
  description = "Primary GCP region for the ephemeral benchmark VPC and optional Cloud Run probe."
  default     = "us-central1"
}

variable "zone" {
  type        = string
  description = "Compute Engine zone for the three-node multi-silicon benchmark topology."
  default     = "us-central1-a"
}

variable "environment" {
  type        = string
  description = "Deployment environment label for ephemeral benchmark resources."
  default     = "benchmark"
}

variable "subnet_cidr" {
  type        = string
  description = "Private IPv4 CIDR block for the isolated benchmark subnet."
  default     = "10.20.0.0/24"
}

variable "max_budget_usd" {
  type        = number
  description = "Hard USD budget ceiling for the ephemeral benchmark run (default $15.00, max $20.00)."
  default     = 15.0

  validation {
    condition     = var.max_budget_usd > 0 && var.max_budget_usd <= 20.0
    error_message = "max_budget_usd must be > 0 and <= 20.0 USD."
  }
}

variable "max_run_duration_seconds" {
  type        = number
  description = "Hard GCE VM maximum run duration in seconds before automatic DELETE (max 10800s / 3h)."
  default     = 10800

  validation {
    condition     = var.max_run_duration_seconds > 0 && var.max_run_duration_seconds <= 10800 && floor(var.max_run_duration_seconds) == var.max_run_duration_seconds
    error_message = "max_run_duration_seconds must be an integer between 1 and 10800."
  }
}

variable "enable_billing_budget" {
  type        = bool
  description = "Opt-in toggle to attach a GCP Billing Budget alert when billingbudgets API is enabled."
  default     = false
}

variable "billing_account_id" {
  type        = string
  description = "Optional GCP billing account ID for budget alerts; never hardcoded."
  default     = ""
}

variable "enable_cloud_run_probe" {
  type        = bool
  description = "Opt-in gate for optional scale-to-zero Cloud Run v2 cold-start probe within the $20 cap."
  default     = false
}

variable "probe_container_image" {
  type        = string
  description = "Container image URI used when enable_cloud_run_probe is true."
  default     = "us-docker.pkg.dev/cloudrun/container/hello"
}
