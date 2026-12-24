locals {
  admin_actions = tolist([
    "kms:DescribeKey",
    "kms:GetKeyPolicy",
    "kms:GetKeyRotationStatus",
    "kms:ListResourceTags",
    "kms:PutKeyPolicy",
    "kms:CreateAlias",
    "kms:DeleteAlias",
    "kms:EnableKey",
    "kms:DisableKey",
    "kms:EnableKeyRotation",
    "kms:DisableKeyRotation",
    "kms:UpdateKeyDescription",
    "kms:TagResource",
    "kms:UntagResource",
    "kms:ScheduleKeyDeletion",
    "kms:CancelKeyDeletion",
  ])

  root_arn = "arn:aws:iam::${var.aws_account_id}:root"

  tags = {
    environment = var.environment
    project     = var.project
  }
}

resource "aws_kms_key" "secrets" {
  region              = var.aws_region
  description         = "Database role password key (${var.name})"
  enable_key_rotation = var.enable_key_rotation
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "Admin"
        Effect    = "Allow"
        Principal = { AWS = local.root_arn }
        Action    = local.admin_actions
        Resource  = "*"
      },
      {
        Sid       = "SecretsManagerUse"
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::${var.aws_account_id}:root" }
        Action    = ["kms:Decrypt", "kms:GenerateDataKey"]
        Resource  = "*"
        Condition = {
          StringEquals = {
            "kms:ViaService" = "secretsmanager.ap-southeast-2.amazonaws.com"
          }
          StringLike = {
            "kms:EncryptionContext:SecretARN" = [
              "arn:aws:secretsmanager:ap-southeast-2:${var.aws_account_id}:secret:${var.name}-app-??????",
              "arn:aws:secretsmanager:ap-southeast-2:${var.aws_account_id}:secret:${var.name}-identity-??????",
              "arn:aws:secretsmanager:ap-southeast-2:${var.aws_account_id}:secret:${var.name}-platform-??????",
              "arn:aws:secretsmanager:ap-southeast-2:${var.aws_account_id}:secret:${var.name}-provision-owner-??????",
              "arn:aws:secretsmanager:ap-southeast-2:${var.aws_account_id}:secret:${var.name}-billing-??????",
              "arn:aws:secretsmanager:ap-southeast-2:${var.aws_account_id}:secret:${var.name}-giving-??????",
              "arn:aws:secretsmanager:ap-southeast-2:${var.aws_account_id}:secret:${var.name}-rate-limit-??????",
              "arn:aws:secretsmanager:ap-southeast-2:${var.aws_account_id}:secret:${var.name}-turnstile-??????",
              "arn:aws:secretsmanager:ap-southeast-2:${var.aws_account_id}:secret:${var.name}-push-??????",
            ]
          }
        }
      },
    ]
  })

  tags = local.tags
}

ephemeral "random_password" "app" {
  length  = 32
  special = false
}

ephemeral "random_password" "identity" {
  length  = 32
  special = false
}

ephemeral "random_password" "platform" {
  length  = 32
  special = false
}

# 64 letters and digits are 48 bytes once decoded as base64. The service needs at least 32.
ephemeral "random_password" "rate_limit" {
  length  = 64
  special = false
}

resource "aws_secretsmanager_secret" "app" {
  region     = var.aws_region
  name       = "${var.name}-app"
  kms_key_id = aws_kms_key.secrets.arn
  tags       = local.tags
}

resource "aws_secretsmanager_secret" "identity" {
  region     = var.aws_region
  name       = "${var.name}-identity"
  kms_key_id = aws_kms_key.secrets.arn
  tags       = local.tags
}

resource "aws_secretsmanager_secret" "platform" {
  region     = var.aws_region
  name       = "${var.name}-platform"
  kms_key_id = aws_kms_key.secrets.arn
  tags       = local.tags
}

resource "aws_secretsmanager_secret" "billing" {
  region     = var.aws_region
  name       = "${var.name}-billing"
  kms_key_id = aws_kms_key.secrets.arn
  tags       = local.tags
}

# The GivingJar base URL, API key and Connect webhook signing secret, as JSON. It has no version
# here: the project owner puts the value in after the apply, so no key ever enters state.
resource "aws_secretsmanager_secret" "giving" {
  region     = var.aws_region
  name       = "${var.name}-giving"
  kms_key_id = aws_kms_key.secrets.arn
  tags       = local.tags
}

resource "aws_secretsmanager_secret" "rate_limit" {
  region     = var.aws_region
  name       = "${var.name}-rate-limit"
  kms_key_id = aws_kms_key.secrets.arn
  tags       = local.tags
}

# Turnstile's secret key. It has no version here: the project owner puts the value in.
resource "aws_secretsmanager_secret" "turnstile" {
  region     = var.aws_region
  name       = "${var.name}-turnstile"
  kms_key_id = aws_kms_key.secrets.arn
  tags       = local.tags
}

# Apple's and Google's push signing keys, as JSON. It has no version here: the project owner puts
# the value in.
resource "aws_secretsmanager_secret" "push" {
  region     = var.aws_region
  name       = "${var.name}-push"
  kms_key_id = aws_kms_key.secrets.arn
  tags       = local.tags
}

resource "aws_secretsmanager_secret_version" "rate_limit" {
  region                   = var.aws_region
  secret_id                = aws_secretsmanager_secret.rate_limit.id
  secret_string_wo         = ephemeral.random_password.rate_limit.result
  secret_string_wo_version = 1
}

resource "aws_secretsmanager_secret_version" "app" {
  region                   = var.aws_region
  secret_id                = aws_secretsmanager_secret.app.id
  secret_string_wo         = ephemeral.random_password.app.result
  secret_string_wo_version = 1
}

resource "aws_secretsmanager_secret_version" "identity" {
  region                   = var.aws_region
  secret_id                = aws_secretsmanager_secret.identity.id
  secret_string_wo         = ephemeral.random_password.identity.result
  secret_string_wo_version = 1
}

resource "aws_secretsmanager_secret_version" "platform" {
  region                   = var.aws_region
  secret_id                = aws_secretsmanager_secret.platform.id
  secret_string_wo         = ephemeral.random_password.platform.result
  secret_string_wo_version = 1
}
