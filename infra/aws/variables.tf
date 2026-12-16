variable "aws_region" {
  type        = string
  description = "AWS deployment region."
  default     = "us-east-1"
}

variable "environment" {
  type        = string
  description = "Deployment environment label."
  default     = "demo"
}

variable "vpc_cidr" {
  type        = string
  description = "CIDR block for the isolated ActGuard VPC."
  default     = "10.42.0.0/16"
}

variable "availability_zones" {
  type        = list(string)
  description = "Two availability zones for subnet distribution."
  default     = ["us-east-1a", "us-east-1b"]

  validation {
    condition     = length(var.availability_zones) == 2
    error_message = "Exactly two availability zones are required."
  }
}

variable "enable_nat_gateway" {
  type        = bool
  description = "Opt-in NAT Gateway toggle; defaults to false for zero idle NAT cost."
  default     = false
}

variable "deletion_protection" {
  type        = bool
  description = "Enable RDS deletion protection (true by default in production; overridable in tests)."
  default     = true
}

variable "db_instance_class" {
  type        = string
  description = "RDS PostgreSQL instance class."
  default     = "db.t4g.micro"
}

variable "eks_kubernetes_version" {
  type        = string
  description = "Kubernetes control-plane version for EKS."
  default     = "1.31"
}

variable "eks_oidc_issuer_url" {
  type        = string
  description = "OIDC issuer URL used for IRSA trust binding."
  default     = "https://oidc.eks.us-east-1.amazonaws.com/id/00000000000000000000000000000000"
}

variable "eks_oidc_thumbprint" {
  type        = string
  description = "SHA-1 thumbprint for the EKS OIDC root CA."
  default     = "9e99a48a9960b14926bb7f3b02e22da2b0ab7280"
}

variable "container_image" {
  type        = string
  description = "Container image URI for ECS Fargate and EKS workloads."
  default     = "ghcr.io/jpili/actguard-infra-chaos:0.1.0"
}
