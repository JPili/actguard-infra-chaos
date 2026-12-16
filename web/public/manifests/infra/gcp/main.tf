# Zero-idle GCP OpenTofu architecture (enable_ephemeral_gke = false by default)
# Cloud Run v2 (--use-http2 / h2c on port 8000, min_instance_count = 0)
# Spot GKE Autopilot (0.25 vCPU / 512 MiB) burst gated <= 4h TTL and <= $8.00 cap
# Zero idle GKE, Cloud SQL, Cloud NAT, External ALB, or GCE VMs
