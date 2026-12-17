mock_provider "aws" {
  mock_resource "aws_iam_role" {
    defaults = {
      arn = "arn:aws:iam::123456789012:role/actguard-mock-role"
    }
  }

  mock_resource "aws_iam_openid_connect_provider" {
    defaults = {
      arn = "arn:aws:iam::123456789012:oidc-provider/oidc.eks.us-east-1.amazonaws.com/id/00000000000000000000000000000000"
    }
  }

  mock_resource "aws_cloudwatch_log_group" {
    defaults = {
      arn = "arn:aws:logs:us-east-1:123456789012:log-group:/ecs/actguard-chaos-engine"
    }
  }
}

variables {
  aws_region = "us-east-1"
}

run "aws_baseline_security_and_zero_idle_nat" {
  command = plan

  assert {
    condition     = aws_vpc.main.enable_dns_hostnames == true && aws_vpc.main.enable_dns_support == true
    error_message = "VPC must enable DNS hostnames and DNS support."
  }

  assert {
    condition     = length(aws_nat_gateway.nat) == 0
    error_message = "NAT Gateway must default to 0 resources for zero idle NAT cost."
  }

  assert {
    condition     = length(aws_subnet.private) == 2 && length(aws_subnet.public) == 2
    error_message = "VPC must provision 2 public and 2 private subnets."
  }

  assert {
    condition     = can(regex("sts:AssumeRoleWithWebIdentity", aws_iam_role.irsa.assume_role_policy)) && can(regex("system:serviceaccount:actguard:actguard", aws_iam_role.irsa.assume_role_policy))
    error_message = "IRSA role trust policy must require AssumeRoleWithWebIdentity scoped to system:serviceaccount:actguard:actguard."
  }

  assert {
    condition     = aws_db_instance.postgres.publicly_accessible == false && aws_db_instance.postgres.storage_encrypted == true && aws_db_instance.postgres.iam_database_authentication_enabled == true && aws_db_instance.postgres.backup_retention_period >= 7 && aws_db_instance.postgres.auto_minor_version_upgrade == true && aws_db_instance.postgres.deletion_protection == true
    error_message = "RDS PostgreSQL must be private, encrypted, IAM-auth enabled, auto-upgraded, deletion-protected, and retain >= 7 days of backups."
  }

  assert {
    condition     = aws_msk_cluster.events.encryption_info[0].encryption_in_transit[0].client_broker == "TLS"
    error_message = "MSK cluster must enforce TLS client_broker encryption in transit."
  }

  assert {
    condition     = aws_eks_cluster.main.vpc_config[0].endpoint_private_access == true && aws_eks_cluster.main.vpc_config[0].endpoint_public_access == false
    error_message = "EKS control plane must use private endpoint access."
  }

  assert {
    condition     = aws_ecs_task_definition.chaos_engine.network_mode == "awsvpc" && aws_ecs_task_definition.chaos_engine.cpu == "256" && aws_ecs_task_definition.chaos_engine.memory == "512"
    error_message = "ECS Fargate task definition must use awsvpc and bounded 0.25 vCPU / 512 MiB resources."
  }
}
