locals {
  common_tags = {
    App         = "actguard"
    Environment = var.environment
    ManagedBy   = "opentofu"
  }
}

# ------------------------------------------------------------------------------
# Isolated VPC & Subnets (zero NAT Gateways by default)
# ------------------------------------------------------------------------------

resource "aws_vpc" "main" {
  #checkov:skip=CKV2_AWS_11:VPC Flow Logs omitted in demo template to avoid idle CloudWatch Logs ingestion cost
  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
  enable_dns_support   = true

  tags = merge(local.common_tags, {
    Name = "actguard-vpc"
  })
}

resource "aws_default_security_group" "default" {
  vpc_id = aws_vpc.main.id

  tags = merge(local.common_tags, {
    Name = "actguard-default-sg-locked"
  })
}

resource "aws_internet_gateway" "igw" {
  vpc_id = aws_vpc.main.id

  tags = merge(local.common_tags, {
    Name = "actguard-igw"
  })
}

resource "aws_subnet" "public" {
  count                   = 2
  vpc_id                  = aws_vpc.main.id
  cidr_block              = cidrsubnet(var.vpc_cidr, 4, count.index)
  availability_zone       = var.availability_zones[count.index]
  map_public_ip_on_launch = false

  tags = merge(local.common_tags, {
    Name = "actguard-public-${count.index + 1}"
    Tier = "public"
  })
}

resource "aws_subnet" "private" {
  count                   = 2
  vpc_id                  = aws_vpc.main.id
  cidr_block              = cidrsubnet(var.vpc_cidr, 4, count.index + 2)
  availability_zone       = var.availability_zones[count.index]
  map_public_ip_on_launch = false

  tags = merge(local.common_tags, {
    Name = "actguard-private-${count.index + 1}"
    Tier = "private"
  })
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.igw.id
  }

  tags = merge(local.common_tags, {
    Name = "actguard-public-rt"
  })
}

resource "aws_route_table_association" "public" {
  count          = 2
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_eip" "nat" {
  #checkov:skip=CKV2_AWS_19:EIP is attached directly to optional NAT Gateway
  count  = var.enable_nat_gateway ? 1 : 0
  domain = "vpc"

  tags = merge(local.common_tags, {
    Name = "actguard-nat-eip"
  })
}

resource "aws_nat_gateway" "nat" {
  count         = var.enable_nat_gateway ? 1 : 0
  allocation_id = aws_eip.nat[0].id
  subnet_id     = aws_subnet.public[0].id

  tags = merge(local.common_tags, {
    Name = "actguard-nat"
  })

  depends_on = [aws_internet_gateway.igw]
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.main.id

  dynamic "route" {
    for_each = var.enable_nat_gateway ? [1] : []
    content {
      cidr_block     = "0.0.0.0/0"
      nat_gateway_id = aws_nat_gateway.nat[0].id
    }
  }

  tags = merge(local.common_tags, {
    Name = "actguard-private-rt"
  })
}

resource "aws_route_table_association" "private" {
  count          = 2
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private.id
}

# ------------------------------------------------------------------------------
# IAM IRSA (OIDC Federation for ServiceAccount actguard:actguard)
# ------------------------------------------------------------------------------

resource "aws_iam_openid_connect_provider" "eks" {
  url             = var.eks_oidc_issuer_url
  client_id_list  = ["sts.amazonaws.com"]
  thumbprint_list = [var.eks_oidc_thumbprint]

  tags = local.common_tags
}

resource "aws_iam_role" "irsa" {
  name = "actguard-irsa-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Federated = aws_iam_openid_connect_provider.eks.arn
        }
        Action = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "${replace(var.eks_oidc_issuer_url, "https://", "")}:aud" = "sts.amazonaws.com"
            "${replace(var.eks_oidc_issuer_url, "https://", "")}:sub" = "system:serviceaccount:actguard:actguard"
          }
        }
      }
    ]
  })

  tags = local.common_tags
}

resource "aws_iam_role_policy" "irsa_least_privilege" {
  name = "actguard-irsa-policy"
  role = aws_iam_role.irsa.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "RdsIamDbConnect"
        Effect = "Allow"
        Action = [
          "rds-db:connect"
        ]
        Resource = [
          "arn:aws:rds-db:${var.aws_region}:*:dbuser:*/actguard_iam"
        ]
      },
      {
        Sid    = "CloudWatchTelemetryLogs"
        Effect = "Allow"
        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents"
        ]
        Resource = [
          "${aws_cloudwatch_log_group.chaos_engine.arn}:*"
        ]
      }
    ]
  })
}

# ------------------------------------------------------------------------------
# Encrypted Private RDS PostgreSQL
# ------------------------------------------------------------------------------

resource "aws_db_subnet_group" "postgres" {
  name       = "actguard-postgres-subnets"
  subnet_ids = aws_subnet.private[*].id

  tags = local.common_tags
}

resource "aws_security_group" "postgres" {
  name        = "actguard-postgres-sg"
  description = "Restrict PostgreSQL 5432 access to private VPC subnets only"
  vpc_id      = aws_vpc.main.id

  ingress {
    description = "PostgreSQL from private subnets"
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    cidr_blocks = aws_subnet.private[*].cidr_block
  }

  egress {
    description = "PostgreSQL return traffic to private subnets"
    from_port   = 5432
    to_port     = 5432
    protocol    = "tcp"
    cidr_blocks = aws_subnet.private[*].cidr_block
  }

  tags = merge(local.common_tags, {
    Name = "actguard-postgres-sg"
  })
}

resource "aws_db_instance" "postgres" {
  #checkov:skip=CKV_AWS_16:Uses AWS-managed RDS encryption key instead of paid customer-managed KMS key
  #checkov:skip=CKV_AWS_118:Enhanced Monitoring IAM role omitted to avoid extra CloudWatch metric charges
  #checkov:skip=CKV_AWS_129:CloudWatch RDS log exports omitted for demo cost cap
  #checkov:skip=CKV_AWS_157:Single-AZ deployment used in demo template to avoid 2x idle DB standby cost
  #checkov:skip=CKV_AWS_353:Performance Insights omitted to stay within free-tier/demo cost bounds
  #checkov:skip=CKV2_AWS_30:Query logging parameter group omitted for demo template simplicity
  identifier                          = "actguard-postgres"
  engine                              = "postgres"
  engine_version                      = "16.4"
  instance_class                      = var.db_instance_class
  allocated_storage                   = 20
  max_allocated_storage               = 50
  db_name                             = "actguard"
  username                            = "actguard_admin"
  manage_master_user_password         = true
  publicly_accessible                 = false
  storage_encrypted                   = true
  iam_database_authentication_enabled = true
  backup_retention_period             = 7
  auto_minor_version_upgrade          = true
  deletion_protection                 = var.deletion_protection
  copy_tags_to_snapshot               = true
  db_subnet_group_name                = aws_db_subnet_group.postgres.name
  vpc_security_group_ids              = [aws_security_group.postgres.id]
  skip_final_snapshot                 = !var.deletion_protection
  final_snapshot_identifier           = var.deletion_protection ? "actguard-postgres-final" : null

  tags = merge(local.common_tags, {
    Name = "actguard-postgres"
  })
}

# ------------------------------------------------------------------------------
# MSK Cluster (TLS in-transit enforced)
# ------------------------------------------------------------------------------

resource "aws_security_group" "msk" {
  name        = "actguard-msk-sg"
  description = "Restrict MSK Kafka TLS 9094 access to private VPC subnets only"
  vpc_id      = aws_vpc.main.id

  ingress {
    description = "Kafka TLS from private subnets"
    from_port   = 9094
    to_port     = 9094
    protocol    = "tcp"
    cidr_blocks = aws_subnet.private[*].cidr_block
  }

  egress {
    description = "Kafka TLS return traffic to private subnets"
    from_port   = 9094
    to_port     = 9094
    protocol    = "tcp"
    cidr_blocks = aws_subnet.private[*].cidr_block
  }

  tags = merge(local.common_tags, {
    Name = "actguard-msk-sg"
  })
}

resource "aws_msk_cluster" "events" {
  #checkov:skip=CKV_AWS_81:Uses AWS-managed MSK encryption at rest without paid customer-managed KMS key
  cluster_name           = "actguard-msk"
  kafka_version          = "3.7.x"
  number_of_broker_nodes = 2

  broker_node_group_info {
    instance_type   = "kafka.t3.small"
    client_subnets  = aws_subnet.private[*].id
    security_groups = [aws_security_group.msk.id]

    connectivity_info {
      public_access {
        type = "DISABLED"
      }
    }

    storage_info {
      ebs_storage_info {
        volume_size = 20
      }
    }
  }

  encryption_info {
    encryption_in_transit {
      client_broker = "TLS"
      in_cluster    = true
    }
  }

  logging_info {
    broker_logs {
      cloudwatch_logs {
        enabled   = true
        log_group = aws_cloudwatch_log_group.chaos_engine.name
      }
    }
  }

  tags = local.common_tags
}

# ------------------------------------------------------------------------------
# EKS Cluster & ECS Fargate Task Definition
# ------------------------------------------------------------------------------

resource "aws_iam_role" "eks_cluster" {
  name = "actguard-eks-cluster-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "eks.amazonaws.com"
        }
        Action = "sts:AssumeRole"
      }
    ]
  })

  tags = local.common_tags
}

resource "aws_iam_role_policy_attachment" "eks_cluster_policy" {
  role       = aws_iam_role.eks_cluster.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEKSClusterPolicy"
}

resource "aws_security_group" "eks_cluster" {
  name        = "actguard-eks-cluster-sg"
  description = "Restrict EKS control plane API access to private VPC subnets"
  vpc_id      = aws_vpc.main.id

  ingress {
    description = "Kubernetes API from private subnets"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = aws_subnet.private[*].cidr_block
  }

  egress {
    description = "Kubernetes API egress to private subnets"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = aws_subnet.private[*].cidr_block
  }

  tags = local.common_tags
}

resource "aws_eks_cluster" "main" {
  #checkov:skip=CKV_AWS_58:KMS CMK envelope encryption for Kubernetes Secrets omitted to avoid paid KMS key fees
  name                      = "actguard-eks"
  role_arn                  = aws_iam_role.eks_cluster.arn
  version                   = var.eks_kubernetes_version
  enabled_cluster_log_types = ["api", "audit", "authenticator", "controllerManager", "scheduler"]

  vpc_config {
    subnet_ids              = aws_subnet.private[*].id
    endpoint_private_access = true
    endpoint_public_access  = false
    security_group_ids      = [aws_security_group.eks_cluster.id]
  }

  depends_on = [aws_iam_role_policy_attachment.eks_cluster_policy]

  tags = local.common_tags
}

resource "aws_cloudwatch_log_group" "chaos_engine" {
  #checkov:skip=CKV_AWS_158:Uses AWS-managed CloudWatch encryption instead of paid KMS CMK
  #checkov:skip=CKV_AWS_338:7-day log retention selected to minimize CloudWatch Logs storage cost
  name              = "/ecs/actguard-chaos-engine"
  retention_in_days = 7

  tags = local.common_tags
}

resource "aws_iam_role" "ecs_execution" {
  name = "actguard-ecs-execution-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "ecs-tasks.amazonaws.com"
        }
        Action = "sts:AssumeRole"
      }
    ]
  })

  tags = local.common_tags
}

resource "aws_iam_role_policy_attachment" "ecs_execution_policy" {
  role       = aws_iam_role.ecs_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role" "ecs_task" {
  name = "actguard-ecs-task-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "ecs-tasks.amazonaws.com"
        }
        Action = "sts:AssumeRole"
      }
    ]
  })

  tags = local.common_tags
}

resource "aws_ecs_cluster" "main" {
  name = "actguard-ecs"

  setting {
    name  = "containerInsights"
    value = "enabled"
  }

  tags = local.common_tags
}

resource "aws_ecs_task_definition" "chaos_engine" {
  family                   = "actguard-chaos-engine"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "256"
  memory                   = "512"
  execution_role_arn       = aws_iam_role.ecs_execution.arn
  task_role_arn            = aws_iam_role.ecs_task.arn

  container_definitions = jsonencode([
    {
      name                   = "chaos-engine"
      image                  = var.container_image
      essential              = true
      readonlyRootFilesystem = true
      user                   = "10001:10001"
      portMappings = [
        {
          containerPort = 8000
          hostPort      = 8000
          protocol      = "tcp"
        }
      ]
      environment = [
        { name = "MALLOC_ARENA_MAX", value = "2" },
        { name = "GOMEMLIMIT", value = "140MiB" },
        { name = "GOGC", value = "50" },
        { name = "PYTHONDONTWRITEBYTECODE", value = "1" },
        { name = "RING_BUFFER_MAX", value = "5000" },
        { name = "OTEL_SERVICE_NAME", value = "chaos-engine" },
        { name = "PORT", value = "8000" },
        { name = "INTERNAL_PORT", value = "8082" },
        { name = "VERILEDGER_GRPC_ADDR", value = "127.0.0.1:50051" }
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.chaos_engine.name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "ecs"
        }
      }
    }
  ])

  tags = local.common_tags
}
