output "vpc_id" {
  description = "ID of the isolated ActGuard VPC."
  value       = aws_vpc.main.id
}

output "private_subnet_ids" {
  description = "IDs of the private subnets."
  value       = aws_subnet.private[*].id
}

output "irsa_role_arn" {
  description = "ARN of the least-privilege IAM IRSA role."
  value       = aws_iam_role.irsa.arn
}

output "rds_endpoint" {
  description = "Endpoint of the private encrypted RDS PostgreSQL instance."
  value       = aws_db_instance.postgres.endpoint
}

output "msk_cluster_arn" {
  description = "ARN of the TLS-enabled MSK cluster."
  value       = aws_msk_cluster.events.arn
}

output "eks_cluster_name" {
  description = "Name of the private-endpoint EKS cluster."
  value       = aws_eks_cluster.main.name
}

output "ecs_task_definition_family" {
  description = "Family name of the Fargate ECS task definition."
  value       = aws_ecs_task_definition.chaos_engine.family
}
