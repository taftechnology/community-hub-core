provider "aws" {
  region = var.aws_region
}

locals {
  name        = "ch-${var.environment}"
  zone_name   = var.environment == "prod" ? "communityhub.one" : "communityhub-staging.net"
  mail_domain = "mail.${local.zone_name}"
  mail_from   = "no-reply@${local.mail_domain}"
  ses_enabled = var.enable_ses
  # The proof inbox takes synthetic mail only, so it never follows production.
  proof_inbox_enabled = var.environment == "staging" && var.enable_ses
  db_ops_count        = var.service_image != null && var.enable_database ? 1 : 0
  db_ops_log_arn      = "arn:aws:logs:${var.aws_region}:${var.aws_account_id}:log-group:${module.envelope.log_group_name}"
  image_publish_count = (
    var.environment == "staging" && var.github_repository_id != null && var.github_repository_owner_id != null
  ) ? 1 : 0
}

resource "terraform_data" "prod_backup" {
  lifecycle {
    precondition {
      condition     = var.environment != "prod" || (var.deletion_protection && var.backup_retention_days >= 7)
      error_message = "prod must set deletion protection and backup retention."
    }
  }
}

check "prod_backup" {
  assert {
    condition     = var.environment != "prod" || (var.deletion_protection && var.backup_retention_days >= 7)
    error_message = "prod must set deletion protection and backup retention."
  }
}

resource "terraform_data" "prod_kms_endpoint" {
  lifecycle {
    precondition {
      condition     = var.environment != "prod" || var.enable_kms_endpoint
      error_message = "prod must enable the KMS endpoint."
    }
  }
}

check "prod_kms_endpoint" {
  assert {
    condition     = var.environment != "prod" || var.enable_kms_endpoint
    error_message = "prod must enable the KMS endpoint."
  }
}

resource "terraform_data" "staging_zone" {
  lifecycle {
    precondition {
      condition     = var.environment != "staging" || var.staging_zone_id != null
      error_message = "staging must pass the registered communityhub-staging.net zone id."
    }
  }
}

check "staging_zone" {
  assert {
    condition     = var.environment != "staging" || var.staging_zone_id != null
    error_message = "staging must pass the registered communityhub-staging.net zone id."
  }
}

resource "terraform_data" "prod_database" {
  lifecycle {
    precondition {
      condition     = var.environment != "prod" || var.enable_database
      error_message = "prod must keep the database."
    }
  }
}

check "prod_database" {
  assert {
    condition     = var.environment != "prod" || var.enable_database
    error_message = "prod must keep the database."
  }
}

resource "terraform_data" "image_needs_database" {
  lifecycle {
    precondition {
      condition     = var.enable_database || var.service_image == null
      error_message = "a set image needs the database."
    }
  }
}

check "image_needs_database" {
  assert {
    condition     = var.enable_database || var.service_image == null
    error_message = "a set image needs the database."
  }
}

module "network" {
  source = "../../modules/aws-network"

  aws_region  = var.aws_region
  name        = local.name
  environment = var.environment
  project     = "community-hub"
}

module "kms" {
  source = "../../modules/aws-kms-storage"

  aws_region     = var.aws_region
  aws_account_id = var.aws_account_id
  name           = local.name
  environment    = var.environment
  project        = "community-hub"
}

module "rds" {
  count  = var.enable_database ? 1 : 0
  source = "../../modules/aws-rds"

  aws_region             = var.aws_region
  name                   = local.name
  environment            = var.environment
  project                = "community-hub"
  subnet_ids             = module.network.private_subnet_ids
  vpc_security_group_ids = [module.network.rds_security_group_id]
  kms_key_arn            = module.kms.key_arn
  deletion_protection    = var.deletion_protection
  backup_retention_days  = var.backup_retention_days
  multi_az               = false
  alarm_topic_arn        = aws_sns_topic.alarms.arn
}

module "db_secrets" {
  source = "../../modules/aws-db-secrets"

  aws_region     = var.aws_region
  aws_account_id = var.aws_account_id
  name           = local.name
  environment    = var.environment
  project        = "community-hub"
}

module "budgets" {
  source = "../../modules/aws-budgets"

  enable_budgets = var.enable_budgets
  environment    = var.environment
  project        = "community-hub"
  name           = local.name
  alert_email    = var.alert_email
}

module "envelope" {
  source = "../../modules/aws-kms-envelope"

  aws_region             = var.aws_region
  aws_account_id         = var.aws_account_id
  name                   = local.name
  environment            = var.environment
  project                = "community-hub"
  vpc_id                 = module.network.vpc_id
  public_subnet_id       = module.network.public_subnet_id
  enable_kms_endpoint    = var.enable_kms_endpoint
  task_security_group_id = module.network.task_security_group_id
  db_secret_arns = [
    module.db_secrets.app_secret_arn,
    module.db_secrets.identity_secret_arn,
    module.db_secrets.platform_secret_arn,
  ]
  db_secrets_key_arn = module.db_secrets.key_arn
  billing_secret_arn = module.db_secrets.billing_secret_arn
  giving_secret_arn  = module.db_secrets.giving_secret_arn
  public_route_secret_arns = [
    module.db_secrets.rate_limit_secret_arn,
    module.db_secrets.turnstile_secret_arn,
    module.db_secrets.push_secret_arn,
  ]
}

resource "aws_sns_topic" "alarms" {
  region = var.aws_region
  name   = "${local.name}-alarms"

  tags = {
    environment = var.environment
    project     = "community-hub"
  }
}

resource "aws_sns_topic_subscription" "alarms" {
  region    = var.aws_region
  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_cloudwatch_log_metric_filter" "missing_hostname_header" {
  region         = var.aws_region
  name           = "${local.name}-missing-hostname-header"
  log_group_name = module.envelope.log_group_name
  pattern        = "{ $.reason = \"missing_hostname_header\" }"

  metric_transformation {
    name      = "MissingHostnameHeader"
    namespace = "CommunityHub/Service"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "missing_hostname_header" {
  region              = var.aws_region
  alarm_name          = "${local.name}-missing-hostname-header"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "MissingHostnameHeader"
  namespace           = "CommunityHub/Service"
  period              = 300
  statistic           = "Sum"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]

  tags = {
    environment = var.environment
    project     = "community-hub"
  }
}

module "ingress" {
  source = "../../modules/aws-ingress"

  aws_region                  = var.aws_region
  aws_account_id              = var.aws_account_id
  name                        = local.name
  environment                 = var.environment
  project                     = "community-hub"
  vpc_id                      = module.network.vpc_id
  private_subnet_ids          = module.network.private_subnet_ids
  task_security_group_id      = module.network.task_security_group_id
  zone_name                   = local.zone_name
  create_public_zone          = var.create_public_zone
  attach_public_dns           = var.attach_public_dns
  public_zone_id              = var.create_public_zone ? null : var.staging_zone_id
  desired_count               = var.desired_count
  service_image               = var.service_image
  turnstile_secret_arn        = var.enable_turnstile ? module.db_secrets.turnstile_secret_arn : null
  push_secret_arn             = var.enable_push ? module.db_secrets.push_secret_arn : null
  rate_limit_secret_arn       = module.db_secrets.rate_limit_secret_arn
  turnstile_site_key          = var.turnstile_site_key
  app_passkey                 = var.app_passkey
  capacity_provider           = var.environment == "prod" ? "FARGATE" : "FARGATE_SPOT"
  task_subnet_ids             = var.environment == "prod" ? module.network.public_subnet_ids : [module.network.public_subnet_id]
  execution_role_arn          = module.envelope.execution_role_arn
  execution_role_name         = module.envelope.execution_role_name
  task_role_arn               = module.envelope.task_role_arn
  log_group_name              = module.envelope.log_group_name
  db_host                     = var.enable_database ? module.rds[0].address : ""
  db_port                     = var.enable_database ? module.rds[0].port : 5432
  envelope_key_arn            = module.envelope.key_arn
  app_secret_arn              = module.db_secrets.app_secret_arn
  identity_secret_arn         = module.db_secrets.identity_secret_arn
  platform_secret_arn         = module.db_secrets.platform_secret_arn
  billing_secret_arn          = module.db_secrets.billing_secret_arn
  giving_secret_arn           = module.db_secrets.giving_secret_arn
  mail_from_address           = local.ses_enabled ? local.mail_from : null
  proof_inbox_domain          = var.environment == "staging" ? local.proof_inbox_domain : null
  support_requests_enabled    = var.support_requests_enabled
  form_mail_enabled           = var.form_mail_enabled
  record_reminders_enabled    = var.record_reminders_enabled
  retention_job_enabled       = var.retention_job_enabled
  volunteer_reminders_enabled = var.volunteer_reminders_enabled
  membership_emails_enabled   = var.membership_emails_enabled
  membership_payments_enabled = var.membership_payments_enabled
  shop_emails_enabled         = var.shop_emails_enabled
  shop_payments_enabled       = var.shop_payments_enabled
  form_uploads_enabled        = var.form_uploads_enabled
  ses_configuration_set       = local.ses_enabled ? aws_sesv2_configuration_set.mail[0].configuration_set_name : null
  broadcast_mail_enabled      = var.broadcast_mail_enabled
  bulk_mail_per_second        = var.bulk_mail_per_second
  files = {
    bucket          = module.files.bucket_name
    public_bucket   = module.files.public_bucket_name
    public_base_url = module.files.public_base_url
    distribution_id = module.files.distribution_id
  }
}

module "files" {
  source = "../../modules/aws-files"

  aws_region  = var.aws_region
  name        = local.name
  environment = var.environment
  project     = "community-hub"
  zone_name   = local.zone_name
  zone_id     = coalesce(module.ingress.public_zone_id, "ZUNUSED")
}

resource "aws_iam_role_policy" "files" {
  name   = "files"
  role   = module.envelope.task_role_name
  policy = module.files.task_policy
}

resource "aws_iam_role" "db_ops_execution" {
  count = local.db_ops_count
  name  = "${local.name}-db-ops-execution"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })

  tags = {
    environment = var.environment
    project     = "community-hub"
  }
}

resource "aws_iam_role" "db_ops_task" {
  count = local.db_ops_count
  name  = "${local.name}-db-ops-task"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })

  tags = {
    environment = var.environment
    project     = "community-hub"
  }
}

resource "aws_iam_role_policy" "db_ops_execution" {
  count = local.db_ops_count
  name  = "db-ops-execution"
  role  = aws_iam_role.db_ops_execution[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "ReadDbSecrets"
        Effect = "Allow"
        Action = ["secretsmanager:GetSecretValue"]
        Resource = [
          module.rds[0].master_user_secret_arn,
          module.db_secrets.app_secret_arn,
          module.db_secrets.identity_secret_arn,
          module.db_secrets.platform_secret_arn,
        ]
      },
      {
        Sid      = "DecryptRoleSecrets"
        Effect   = "Allow"
        Action   = ["kms:Decrypt"]
        Resource = module.db_secrets.key_arn
      },
      {
        Sid      = "PullAuth"
        Effect   = "Allow"
        Action   = ["ecr:GetAuthorizationToken"]
        Resource = "*"
      },
      {
        Sid    = "PullImage"
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:GetDownloadUrlForLayer",
          "ecr:BatchGetImage",
        ]
        Resource = module.ingress.repository_arn
      },
      {
        Sid      = "WriteServiceLogs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = ["${local.db_ops_log_arn}:*"]
      },
    ]
  })
}

resource "aws_ecs_task_definition" "db_ops" {
  count                    = local.db_ops_count
  region                   = var.aws_region
  family                   = "${local.name}-db-ops"
  cpu                      = "256"
  memory                   = "512"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  execution_role_arn       = aws_iam_role.db_ops_execution[0].arn
  task_role_arn            = aws_iam_role.db_ops_task[0].arn

  runtime_platform {
    cpu_architecture        = "ARM64"
    operating_system_family = "LINUX"
  }

  container_definitions = jsonencode([
    {
      name                   = "db-ops"
      image                  = var.service_image
      essential              = true
      user                   = "node"
      command                = ["node", "/app/db-bootstrap.js"]
      readonlyRootFilesystem = true
      mountPoints = [{
        sourceVolume  = "tmp"
        containerPath = "/tmp"
        readOnly      = false
      }]
      environment = [
        { name = "PGHOST", value = module.rds[0].address },
        { name = "PGPORT", value = tostring(module.rds[0].port) },
        { name = "PGDATABASE", value = "communityhub" },
        { name = "PGUSER", value = "postgres" },
      ]
      secrets = [
        { name = "PGPASSWORD_MASTER", valueFrom = "${module.rds[0].master_user_secret_arn}:password::" },
        { name = "PGPASSWORD_APP", valueFrom = module.db_secrets.app_secret_arn },
        { name = "PGPASSWORD_IDENTITY", valueFrom = module.db_secrets.identity_secret_arn },
        { name = "PGPASSWORD_PLATFORM", valueFrom = module.db_secrets.platform_secret_arn },
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = module.envelope.log_group_name
          awslogs-region        = "ap-southeast-2"
          awslogs-stream-prefix = "db-ops"
        }
      }
    }
  ])

  volume {
    name = "tmp"
  }

  tags = {
    environment = var.environment
    project     = "community-hub"
  }
}

resource "terraform_data" "github_ids" {
  lifecycle {
    precondition {
      condition     = var.environment != "staging" || (var.github_repository_id != null && var.github_repository_owner_id != null)
      error_message = "staging image publish requires the GitHub repository id and owner id."
    }
  }
}

check "github_ids" {
  assert {
    condition     = var.environment != "staging" || (var.github_repository_id != null && var.github_repository_owner_id != null)
    error_message = "staging image publish requires the GitHub repository id and owner id."
  }
}

resource "aws_iam_openid_connect_provider" "github" {
  count          = local.image_publish_count
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

resource "aws_iam_role" "image_publish" {
  count = local.image_publish_count
  name  = "ch-staging-image-publish"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Federated = aws_iam_openid_connect_provider.github[0].arn
        }
        Action = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "token.actions.githubusercontent.com:aud"                 = "sts.amazonaws.com"
            "token.actions.githubusercontent.com:sub"                 = "repo:taftechnology@${var.github_repository_owner_id}/community-hub-core@${var.github_repository_id}:ref:refs/heads/main"
            "token.actions.githubusercontent.com:job_workflow_ref"    = "taftechnology/community-hub-core/.github/workflows/ci.yml@refs/heads/main"
            "token.actions.githubusercontent.com:repository_id"       = var.github_repository_id
            "token.actions.githubusercontent.com:repository_owner_id" = var.github_repository_owner_id
          }
        }
      },
    ]
  })
}

module "admin_static" {
  count  = local.image_publish_count
  source = "../../modules/aws-admin-static"

  aws_region  = var.aws_region
  name        = local.name
  environment = var.environment
  project     = "community-hub"
  zone_name   = local.zone_name
  zone_id     = coalesce(var.staging_zone_id, "ZUNUSED")

  upload_origin       = module.files.upload_origin
  public_files_origin = module.files.public_base_url
}

resource "aws_iam_role" "admin_publish" {
  count = local.image_publish_count
  name  = "ch-staging-admin-publish"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Federated = aws_iam_openid_connect_provider.github[count.index].arn
        }
        Action = "sts:AssumeRoleWithWebIdentity"
        Condition = {
          StringEquals = {
            "token.actions.githubusercontent.com:aud"                 = "sts.amazonaws.com"
            "token.actions.githubusercontent.com:sub"                 = "repo:taftechnology@${var.github_repository_owner_id}/community-hub-core@${var.github_repository_id}:ref:refs/heads/main"
            "token.actions.githubusercontent.com:job_workflow_ref"    = "taftechnology/community-hub-core/.github/workflows/ci.yml@refs/heads/main"
            "token.actions.githubusercontent.com:repository_id"       = var.github_repository_id
            "token.actions.githubusercontent.com:repository_owner_id" = var.github_repository_owner_id
          }
        }
      },
    ]
  })
}

resource "aws_iam_role_policy" "admin_publish" {
  count  = local.image_publish_count
  name   = "admin-publish"
  role   = aws_iam_role.admin_publish[count.index].id
  policy = module.admin_static[count.index].publish_policy
}

resource "aws_iam_role_policy" "image_publish" {
  count = local.image_publish_count
  name  = "image-publish"
  role  = aws_iam_role.image_publish[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      {
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:InitiateLayerUpload",
          "ecr:UploadLayerPart",
          "ecr:CompleteLayerUpload",
          "ecr:PutImage",
          "ecr:BatchGetImage",
          "ecr:DescribeImages",
          "ecr:DescribeImageScanFindings",
        ]
        Resource = module.ingress.repository_arn
      },
    ]
  })
}
