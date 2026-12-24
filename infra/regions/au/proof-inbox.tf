# Staging-only inbox for the milestone proof harness (tooling/proof).
# Synthetic staff addresses on inbox.<staging zone> receive mail into a private
# bucket. Nothing here exists in prod.

locals {
  proof_inbox_domain = "inbox.${local.zone_name}"
  # S3 names are global, so AWS appends a unique suffix. Read the real name from the resource.
  proof_inbox_bucket_prefix = "${local.name}-proof-inbox-"
  proof_inbox_rule_set      = "${local.name}-proof"
  proof_inbox_rule          = "inbox"
  proof_inbox_rule_arn      = "arn:aws:ses:${var.aws_region}:${var.aws_account_id}:receipt-rule-set/${local.proof_inbox_rule_set}:receipt-rule/${local.proof_inbox_rule}"
}

resource "aws_s3_bucket" "proof_inbox" {
  count         = local.proof_inbox_enabled ? 1 : 0
  bucket_prefix = local.proof_inbox_bucket_prefix
  region        = var.aws_region
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "proof_inbox" {
  count                   = local.proof_inbox_enabled ? 1 : 0
  bucket                  = aws_s3_bucket.proof_inbox[0].id
  region                  = var.aws_region
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "proof_inbox" {
  count  = local.proof_inbox_enabled ? 1 : 0
  bucket = aws_s3_bucket.proof_inbox[0].id
  region = var.aws_region

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "proof_inbox" {
  count  = local.proof_inbox_enabled ? 1 : 0
  bucket = aws_s3_bucket.proof_inbox[0].id
  region = var.aws_region

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "proof_inbox" {
  count  = local.proof_inbox_enabled ? 1 : 0
  bucket = aws_s3_bucket.proof_inbox[0].id
  region = var.aws_region

  rule {
    id     = "expire-mail"
    status = "Enabled"

    filter {}

    expiration {
      days = 1
    }
  }
}

resource "aws_s3_bucket_policy" "proof_inbox" {
  count  = local.proof_inbox_enabled ? 1 : 0
  bucket = aws_s3_bucket.proof_inbox[0].id
  region = var.aws_region

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AllowSesPutMail"
        Effect    = "Allow"
        Principal = { Service = "ses.amazonaws.com" }
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.proof_inbox[0].arn}/mail/*"
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = var.aws_account_id
            "aws:SourceArn"     = local.proof_inbox_rule_arn
          }
        }
      },
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.proof_inbox[0].arn, "${aws_s3_bucket.proof_inbox[0].arn}/*"]
        Condition = {
          Bool = { "aws:SecureTransport" = "false" }
        }
      },
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.proof_inbox]
}

resource "aws_sesv2_email_identity" "proof_inbox" {
  count          = local.proof_inbox_enabled ? 1 : 0
  email_identity = local.proof_inbox_domain

  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }
}

resource "aws_route53_record" "proof_inbox_dkim" {
  count   = local.proof_inbox_enabled ? 3 : 0
  zone_id = coalesce(var.staging_zone_id, "ZUNUSED")
  name    = "${aws_sesv2_email_identity.proof_inbox[0].dkim_signing_attributes[0].tokens[count.index]}._domainkey.${local.proof_inbox_domain}"
  type    = "CNAME"
  ttl     = 300
  records = ["${aws_sesv2_email_identity.proof_inbox[0].dkim_signing_attributes[0].tokens[count.index]}.dkim.amazonses.com"]
}

resource "aws_route53_record" "proof_inbox_mx" {
  count   = local.proof_inbox_enabled ? 1 : 0
  zone_id = coalesce(var.staging_zone_id, "ZUNUSED")
  name    = local.proof_inbox_domain
  type    = "MX"
  ttl     = 300
  records = ["10 inbound-smtp.${var.aws_region}.amazonaws.com"]
}

resource "aws_ses_receipt_rule_set" "proof_inbox" {
  count         = local.proof_inbox_enabled ? 1 : 0
  rule_set_name = local.proof_inbox_rule_set
}

resource "aws_ses_active_receipt_rule_set" "proof_inbox" {
  count         = local.proof_inbox_enabled ? 1 : 0
  rule_set_name = aws_ses_receipt_rule_set.proof_inbox[0].rule_set_name
}

resource "aws_ses_receipt_rule" "proof_inbox" {
  count         = local.proof_inbox_enabled ? 1 : 0
  name          = local.proof_inbox_rule
  rule_set_name = aws_ses_receipt_rule_set.proof_inbox[0].rule_set_name
  recipients    = [local.proof_inbox_domain]
  enabled       = true
  scan_enabled  = true
  tls_policy    = "Require"

  s3_action {
    bucket_name       = aws_s3_bucket.proof_inbox[0].id
    object_key_prefix = "mail/"
    position          = 1
  }

  depends_on = [aws_s3_bucket_policy.proof_inbox]
}
