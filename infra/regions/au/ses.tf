resource "aws_sesv2_configuration_set" "mail" {
  count                  = local.ses_enabled ? 1 : 0
  configuration_set_name = "${local.name}-mail"

  delivery_options {
    tls_policy = "REQUIRE"
  }

  reputation_options {
    reputation_metrics_enabled = true
  }

  suppression_options {
    suppressed_reasons = ["BOUNCE", "COMPLAINT"]
  }

  sending_options {
    sending_enabled = true
  }
}

resource "aws_sesv2_email_identity" "mail" {
  count                  = local.ses_enabled ? 1 : 0
  email_identity         = local.mail_domain
  configuration_set_name = aws_sesv2_configuration_set.mail[0].configuration_set_name

  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }
}

resource "aws_sesv2_email_identity_mail_from_attributes" "mail" {
  count                  = local.ses_enabled ? 1 : 0
  email_identity         = aws_sesv2_email_identity.mail[0].email_identity
  mail_from_domain       = "bounces.${local.mail_domain}"
  behavior_on_mx_failure = "USE_DEFAULT_VALUE"
}

resource "aws_route53_record" "ses_dkim" {
  count   = local.ses_enabled ? 3 : 0
  zone_id = coalesce(module.ingress.public_zone_id, "ZUNUSED")
  name    = "${aws_sesv2_email_identity.mail[0].dkim_signing_attributes[0].tokens[count.index]}._domainkey.${local.mail_domain}"
  type    = "CNAME"
  ttl     = 300
  records = ["${aws_sesv2_email_identity.mail[0].dkim_signing_attributes[0].tokens[count.index]}.dkim.amazonses.com"]
}

resource "aws_route53_record" "ses_mail_from_mx" {
  count   = local.ses_enabled ? 1 : 0
  zone_id = coalesce(module.ingress.public_zone_id, "ZUNUSED")
  name    = "bounces.${local.mail_domain}"
  type    = "MX"
  ttl     = 300
  records = ["10 feedback-smtp.ap-southeast-2.amazonses.com"]
}

resource "aws_route53_record" "ses_mail_from_txt" {
  count   = local.ses_enabled ? 1 : 0
  zone_id = coalesce(module.ingress.public_zone_id, "ZUNUSED")
  name    = "bounces.${local.mail_domain}"
  type    = "TXT"
  ttl     = 300
  records = ["v=spf1 include:amazonses.com ~all"]
}

resource "aws_route53_record" "ses_dmarc_txt" {
  count   = local.ses_enabled ? 1 : 0
  zone_id = coalesce(module.ingress.public_zone_id, "ZUNUSED")
  name    = "_dmarc.${local.mail_domain}"
  type    = "TXT"
  ttl     = 300
  records = ["v=DMARC1; p=none;"]
}

resource "aws_iam_role_policy" "ses_send" {
  count = local.ses_enabled ? 1 : 0
  name  = "ses-send"
  role  = module.envelope.task_role_name

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = ["ses:SendEmail"]
        Resource = [
          "arn:aws:ses:${var.aws_region}:${var.aws_account_id}:identity/*",
          aws_sesv2_configuration_set.mail[0].arn,
        ]
        Condition = {
          StringEquals = {
            "ses:FromAddress" = local.mail_from
          }
        }
      },
      # The sender reads the account's sending limits before each pass. IAM gives
      # ses:GetAccount no resource type, so the resource has to be "*".
      {
        Effect   = "Allow"
        Action   = ["ses:GetAccount"]
        Resource = "*"
      },
    ]
  })
}

# SES publishes these account-wide rates only while mail is being sent, so a gap
# keeps the last state: a breach stays in alarm until a lower rate arrives.
resource "aws_cloudwatch_metric_alarm" "ses_reputation" {
  for_each = local.ses_enabled ? {
    bounce    = { metric = "Reputation.BounceRate", threshold = 0.02 }
    complaint = { metric = "Reputation.ComplaintRate", threshold = 0.001 }
  } : {}

  region              = var.aws_region
  alarm_name          = "${local.name}-ses-${each.key}-rate"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = each.value.metric
  namespace           = "AWS/SES"
  period              = 3600
  statistic           = "Average"
  threshold           = each.value.threshold
  treat_missing_data  = "ignore"
  alarm_actions       = [aws_sns_topic.alarms.arn]

  tags = {
    environment = var.environment
    project     = "community-hub"
  }
}
