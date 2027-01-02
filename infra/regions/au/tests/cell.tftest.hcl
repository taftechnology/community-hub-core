mock_provider "aws" {
  override_during = plan

  mock_resource "aws_db_instance" {
    defaults = {
      address = "ch-staging-postgres.xxxxx.ap-southeast-2.rds.amazonaws.com"
      port    = 5432
      master_user_secret = [
        {
          secret_arn    = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:master"
          secret_status = "active"
          kms_key_id    = "alias/aws/secretsmanager"
        },
      ]
    }
  }

  mock_resource "aws_security_group" {
    defaults = {
      id = "sg-mock"
    }
  }

  mock_resource "aws_vpc_endpoint" {
    defaults = {
      id = "vpce-mock"
    }
  }

  mock_resource "aws_iam_role" {
    defaults = {
      arn                 = "arn:aws:iam::123456789012:role/mock"
      id                  = "mock-role"
      managed_policy_arns = null
    }
  }

  mock_resource "aws_iam_openid_connect_provider" {
    defaults = {
      arn             = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
      thumbprint_list = null
    }
  }

  mock_resource "aws_acm_certificate" {
    defaults = {
      arn = "arn:aws:acm:ap-southeast-2:123456789012:certificate/mock"
      domain_validation_options = [
        {
          domain_name           = "au.api.example"
          resource_record_name  = "_x.au.api.example."
          resource_record_type  = "CNAME"
          resource_record_value = "_x.acm-validations.aws."
        },
      ]
    }
  }

  mock_resource "aws_sns_topic" {
    defaults = {
      arn = "arn:aws:sns:ap-southeast-2:123456789012:ch-staging-alarms"
    }
  }

  mock_resource "aws_apigatewayv2_domain_name" {
    defaults = {
      id = "domain-mock"
      domain_name_configuration = {
        target_domain_name = "d-mock.execute-api.ap-southeast-2.amazonaws.com"
        hosted_zone_id     = "ZMOCK"
      }
    }
  }

  mock_resource "aws_kms_key" {
    defaults = {
      arn = "arn:aws:kms:ap-southeast-2:123456789012:key/mock-key"
    }
  }

  mock_resource "aws_s3_bucket" {
    defaults = {
      arn                         = "arn:aws:s3:::mock-bucket"
      bucket_regional_domain_name = "mock-bucket.s3.ap-southeast-2.amazonaws.com"
    }
  }

  mock_resource "aws_cloudfront_distribution" {
    defaults = {
      id             = "E123MOCKFILES"
      arn            = "arn:aws:cloudfront::123456789012:distribution/E123MOCKFILES"
      domain_name    = "d111111abcdef8.cloudfront.net"
      hosted_zone_id = "Z2FDTNDATAQYW2"
    }
  }

  mock_resource "aws_sesv2_email_identity" {
    defaults = {
      dkim_signing_attributes = {
        tokens = ["tok1", "tok2", "tok3"]
      }
    }
  }

  mock_resource "aws_sesv2_configuration_set" {
    defaults = {
      arn = "arn:aws:ses:ap-southeast-2:123456789012:configuration-set/mock-set"
    }
  }
}

run "staging_happy" {
  command = plan

  variables {
    aws_region                 = "ap-southeast-2"
    aws_account_id             = "123456789012"
    environment                = "staging"
    enable_ses                 = true
    deletion_protection        = false
    backup_retention_days      = 0
    alert_email                = "alerts@example.com"
    staging_zone_id            = "ZSTAGING"
    create_public_zone         = false
    attach_public_dns          = true
    github_repository_id       = "100000000001"
    github_repository_owner_id = "100000000002"
  }

  override_resource {
    target = module.ingress.aws_apigatewayv2_api.tenant
    values = {
      id = "api-tenant"
    }
    override_during = plan
  }

  override_resource {
    target = module.ingress.aws_apigatewayv2_api.ops
    values = {
      id = "api-ops"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.billing
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:billing"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.giving
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:giving"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.rate_limit
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:rate-limit"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.turnstile
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:turnstile"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.push
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:push"
    }
    override_during = plan
  }

  override_resource {
    target = aws_s3_bucket.proof_inbox[0]
    values = {
      id  = "ch-staging-proof-inbox-2026"
      arn = "arn:aws:s3:::ch-staging-proof-inbox-2026"
    }
    override_during = plan
  }

  assert {
    condition     = length(regexall("(?m)^\\s*environment\\s*=\\s*\"staging\"", file("${path.module}/env/staging.tfvars"))) > 0
    error_message = "env/staging.tfvars must set environment = \"staging\""
  }

  assert {
    condition     = length(regexall("(?m)^\\s*backup_retention_days\\s*=\\s*0\\s*$", file("${path.module}/env/staging.tfvars"))) == 1
    error_message = "env/staging.tfvars must set backup_retention_days = 0"
  }

  assert {
    condition = (
      module.db_secrets.billing_secret_arn == "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:billing" &&
      !strcontains(regex("db_secret_arns\\s*=\\s*\\[[^\\]]*\\]", file("${path.module}/main.tf")), "billing") &&
      length(regexall("(?m)^\\s*billing_secret_arn\\s*=\\s*module\\.db_secrets\\.billing_secret_arn\\s*$", file("${path.module}/main.tf"))) == 2
    )
    error_message = "billing secret must exist, not be in db_secret_arns, and be passed to envelope and ingress"
  }

  assert {
    condition = (
      module.db_secrets.giving_secret_arn == "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:giving" &&
      !strcontains(regex("db_secret_arns\\s*=\\s*\\[[^\\]]*\\]", file("${path.module}/main.tf")), "giving") &&
      length(regexall("(?m)^\\s*giving_secret_arn\\s*=\\s*module\\.db_secrets\\.giving_secret_arn\\s*$", file("${path.module}/main.tf"))) == 2
    )
    error_message = "giving secret must exist, not be in db_secret_arns, and be passed to envelope and ingress"
  }

  assert {
    condition = (
      length(jsondecode(output.storage_key_policy).Statement) == 1 &&
      jsondecode(output.storage_key_policy).Statement[0].Sid == "Enable IAM User Permissions" &&
      jsondecode(output.storage_key_policy).Statement[0].Principal.AWS == "arn:aws:iam::123456789012:root" &&
      jsondecode(output.storage_key_policy).Statement[0].Action == "kms:*" &&
      jsondecode(output.storage_key_policy).Statement[0].Resource == "*"
    )
    error_message = "storage key policy must be the single account-root kms:* statement"
  }

  assert {
    condition     = !strcontains(output.storage_key_policy, "ch-staging-task")
    error_message = "storage key policy must not reference the envelope task role"
  }

  assert {
    condition = (
      length(jsondecode(output.envelope_key_policy).Statement) == 6 &&
      jsondecode(output.envelope_key_policy).Statement[5].Sid == "ReplicateToMelbourne" &&
      length([
        for statement in jsondecode(output.envelope_key_policy).Statement : statement
        if contains(["GenerateDataKeyOrg", "GenerateDataKeyIdentity", "DecryptOrg", "DecryptIdentity"], statement.Sid)
      ]) == 4 &&
      alltrue([
        for statement in jsondecode(output.envelope_key_policy).Statement :
        statement.Principal.AWS == "arn:aws:iam::123456789012:role/ch-staging-task"
        if contains(["GenerateDataKeyOrg", "GenerateDataKeyIdentity", "DecryptOrg", "DecryptIdentity"], statement.Sid)
      ]) &&
      !strcontains(output.envelope_key_policy, "aws:SourceVpce")
    )
    error_message = "default staging plan must bind four cryptographic statements to the task role and must not contain aws:SourceVpce"
  }

  assert {
    condition     = module.envelope.endpoint_id == null
    error_message = "endpoint_id must be null when the KMS endpoint is off"
  }

  assert {
    condition = alltrue([
      for statement in jsondecode(output.execution_policy).Statement :
      alltrue([for action in statement.Action : !strcontains(action, "kms:")])
    ])
    error_message = "service execution log policy must not call kms"
  }

  assert {
    condition     = !strcontains(file("${path.module}/env/staging.tfvars"), "policy_probe_action")
    error_message = "env/staging.tfvars must not set policy_probe_action"
  }

  assert {
    condition     = !strcontains(file("${path.module}/env/prod.tfvars"), "policy_probe_action")
    error_message = "env/prod.tfvars must not set policy_probe_action"
  }

  assert {
    condition     = var.enable_budgets == false
    error_message = "enable_budgets must default to false when unset"
  }

  assert {
    condition = (
      var.enable_turnstile == false &&
      length(regexall("(?m)^\\s*enable_turnstile\\s*=\\s*true\\s*$", file("${path.module}/env/staging.tfvars"))) == 1 &&
      length(regexall("(?m)^\\s*turnstile_site_key\\s*=\\s*\"1x[0-9A-Z]+\"\\s*$", file("${path.module}/env/staging.tfvars"))) == 1 &&
      length(regexall("(?m)^\\s*enable_turnstile\\s*=\\s*false\\s*$", file("${path.module}/env/prod.tfvars"))) == 1 &&
      !strcontains(file("${path.module}/env/prod.tfvars"), "turnstile_site_key")
    )
    error_message = "Turnstile is off by default and in prod.tfvars, which names no site key; staging.tfvars turns it on with a test site key"
  }

  assert {
    condition = (
      length(regexall("(?m)^\\s*rate_limit_secret_arn\\s*=\\s*module\\.db_secrets\\.rate_limit_secret_arn\\s*$", file("${path.module}/main.tf"))) == 1 &&
      length(regexall("(?m)^\\s*turnstile_secret_arn\\s*=\\s*var\\.enable_turnstile \\? module\\.db_secrets\\.turnstile_secret_arn : null\\s*$", file("${path.module}/main.tf"))) == 1 &&
      length(regexall("public_route_secret_arns\\s*=\\s*\\[\\s*module\\.db_secrets\\.rate_limit_secret_arn,\\s*module\\.db_secrets\\.turnstile_secret_arn,\\s*module\\.db_secrets\\.push_secret_arn,\\s*\\]", file("${path.module}/main.tf"))) == 1
    )
    error_message = "the execution role reads these three secrets by their own ARNs, the task always takes the rate-limit key, and Turnstile's only when switched on"
  }

  assert {
    condition = (
      var.enable_push == false &&
      length(regexall("(?m)^\\s*push_secret_arn\\s*=\\s*var\\.enable_push \\? module\\.db_secrets\\.push_secret_arn : null\\s*$", file("${path.module}/main.tf"))) == 1 &&
      alltrue([
        for var_file in fileset("${path.module}/env", "*.tfvars*") :
        !strcontains(file("${path.module}/env/${var_file}"), "enable_push")
      ])
    )
    error_message = "push is off by default, no var file turns it on, and the task gets the keys only when it is on"
  }

  assert {
    condition = (
      var.support_requests_enabled == false &&
      length(regexall("(?m)^\\s*support_requests_enabled\\s*=\\s*true\\s*$", file("${path.module}/env/staging.tfvars"))) == 1 &&
      !strcontains(file("${path.module}/env/prod.tfvars"), "support_requests_enabled")
    )
    error_message = "support_requests_enabled defaults to false, staging.tfvars turns it on, and prod.tfvars does not mention it"
  }

  assert {
    condition = (
      var.form_mail_enabled == false &&
      length(regexall("(?m)^\\s*form_mail_enabled\\s*=\\s*true\\s*$", file("${path.module}/env/staging.tfvars"))) == 1 &&
      !strcontains(file("${path.module}/env/prod.tfvars"), "form_mail_enabled")
    )
    error_message = "form_mail_enabled defaults to false, staging.tfvars turns it on, and prod.tfvars does not mention it"
  }

  assert {
    condition = (
      var.record_reminders_enabled == false &&
      length(regexall("(?m)^\\s*record_reminders_enabled\\s*=\\s*true\\s*$", file("${path.module}/env/staging.tfvars"))) == 1 &&
      !strcontains(file("${path.module}/env/prod.tfvars"), "record_reminders_enabled")
    )
    error_message = "record_reminders_enabled defaults to false, staging.tfvars turns it on, and prod.tfvars does not mention it"
  }

  assert {
    condition = (
      var.retention_job_enabled == true &&
      !strcontains(file("${path.module}/env/staging.tfvars"), "retention_job_enabled") &&
      !strcontains(file("${path.module}/env/prod.tfvars"), "retention_job_enabled")
    )
    error_message = "retention_job_enabled defaults to true, and neither staging.tfvars nor prod.tfvars turns it off"
  }

  assert {
    condition = (
      var.membership_emails_enabled == false &&
      length(regexall("(?m)^\\s*membership_emails_enabled\\s*=\\s*true\\s*$", file("${path.module}/env/staging.tfvars"))) == 1 &&
      !strcontains(file("${path.module}/env/prod.tfvars"), "membership_emails_enabled")
    )
    error_message = "membership_emails_enabled defaults to false, staging.tfvars turns it on, and prod.tfvars does not mention it"
  }

  # GivingJar must be deployed first, so neither environment turns it on yet.
  assert {
    condition = (
      var.membership_payments_enabled == false &&
      !strcontains(file("${path.module}/env/staging.tfvars"), "membership_payments_enabled") &&
      !strcontains(file("${path.module}/env/prod.tfvars"), "membership_payments_enabled")
    )
    error_message = "membership_payments_enabled defaults to false, and neither staging.tfvars nor prod.tfvars mentions it"
  }

  assert {
    condition = (
      var.shop_emails_enabled == false &&
      length(regexall("(?m)^\\s*shop_emails_enabled\\s*=\\s*true\\s*$", file("${path.module}/env/staging.tfvars"))) == 1 &&
      !strcontains(file("${path.module}/env/prod.tfvars"), "shop_emails_enabled")
    )
    error_message = "shop_emails_enabled defaults to false, staging.tfvars turns it on, and prod.tfvars does not mention it"
  }

  # GivingJar must be deployed with shop payments first, so neither environment turns it on yet.
  assert {
    condition = (
      var.shop_payments_enabled == false &&
      !strcontains(file("${path.module}/env/staging.tfvars"), "shop_payments_enabled") &&
      !strcontains(file("${path.module}/env/prod.tfvars"), "shop_payments_enabled")
    )
    error_message = "shop_payments_enabled defaults to false, and neither staging.tfvars nor prod.tfvars mentions it"
  }

  assert {
    condition = (
      var.volunteer_reminders_enabled == false &&
      length(regexall("(?m)^\\s*volunteer_reminders_enabled\\s*=\\s*true\\s*$", file("${path.module}/env/staging.tfvars"))) == 1 &&
      !strcontains(file("${path.module}/env/prod.tfvars"), "volunteer_reminders_enabled")
    )
    error_message = "volunteer_reminders_enabled defaults to false, staging.tfvars turns it on, and prod.tfvars does not mention it"
  }

  assert {
    condition = (
      var.form_uploads_enabled == false &&
      length(regexall("(?m)^\\s*form_uploads_enabled\\s*=\\s*true\\s*$", file("${path.module}/env/staging.tfvars"))) == 1 &&
      !strcontains(file("${path.module}/env/prod.tfvars"), "form_uploads_enabled")
    )
    error_message = "form_uploads_enabled defaults to false, staging.tfvars turns it on, and prod.tfvars does not mention it"
  }

  assert {
    condition     = module.ingress.api_hostname == "au.api.communityhub-staging.net" && module.ingress.ecs_service_desired_count == 0
    error_message = "staging root attaches the staging names and plans no ECS service"
  }

  assert {
    condition     = length(aws_ecs_task_definition.db_ops) == 0 && length(aws_iam_role.db_ops_execution) == 0
    error_message = "an unset image plans no ops task"
  }

  assert {
    condition = (
      length(aws_sesv2_email_identity.mail) == 1 &&
      aws_sesv2_email_identity.mail[0].email_identity == "mail.communityhub-staging.net" &&
      aws_sesv2_email_identity.mail[0].configuration_set_name == aws_sesv2_configuration_set.mail[0].configuration_set_name &&
      aws_sesv2_email_identity.mail[0].dkim_signing_attributes[0].next_signing_key_length == "RSA_2048_BIT"
    )
    error_message = "staging creates SES email identity with dkim RSA_2048_BIT and default configuration set"
  }

  assert {
    condition = (
      length(aws_sesv2_email_identity_mail_from_attributes.mail) == 1 &&
      aws_sesv2_email_identity_mail_from_attributes.mail[0].email_identity == "mail.communityhub-staging.net" &&
      aws_sesv2_email_identity_mail_from_attributes.mail[0].mail_from_domain == "bounces.mail.communityhub-staging.net" &&
      aws_sesv2_email_identity_mail_from_attributes.mail[0].behavior_on_mx_failure == "USE_DEFAULT_VALUE"
    )
    error_message = "staging configures custom MAIL FROM domain on email identity"
  }

  assert {
    condition = (
      length(aws_sesv2_configuration_set.mail) == 1 &&
      aws_sesv2_configuration_set.mail[0].delivery_options[0].tls_policy == "REQUIRE" &&
      aws_sesv2_configuration_set.mail[0].reputation_options[0].reputation_metrics_enabled == true &&
      toset(aws_sesv2_configuration_set.mail[0].suppression_options[0].suppressed_reasons) == toset(["BOUNCE", "COMPLAINT"]) &&
      aws_sesv2_configuration_set.mail[0].sending_options[0].sending_enabled == true &&
      length(aws_sesv2_configuration_set.mail[0].tracking_options) == 0 &&
      length(aws_sesv2_configuration_set.mail[0].vdm_options) == 0 &&
      !strcontains(file("${path.module}/ses.tf"), "event_destination") &&
      !strcontains(file("${path.module}/ses.tf"), "vdm_options") &&
      !strcontains(file("${path.module}/ses.tf"), "tracking_options")
    )
    error_message = "staging configuration set has tls REQUIRE, suppression reasons, and no tracking/vdm/destination"
  }

  assert {
    condition = (
      length(aws_route53_record.ses_dkim) == 3 &&
      aws_route53_record.ses_dkim[0].name == "tok1._domainkey.mail.communityhub-staging.net" &&
      aws_route53_record.ses_dkim[0].type == "CNAME" &&
      aws_route53_record.ses_dkim[0].ttl == 300 &&
      aws_route53_record.ses_dkim[0].records == toset(["tok1.dkim.amazonses.com"]) &&
      aws_route53_record.ses_dkim[1].name == "tok2._domainkey.mail.communityhub-staging.net" &&
      aws_route53_record.ses_dkim[1].records == toset(["tok2.dkim.amazonses.com"]) &&
      aws_route53_record.ses_dkim[2].name == "tok3._domainkey.mail.communityhub-staging.net" &&
      aws_route53_record.ses_dkim[2].records == toset(["tok3.dkim.amazonses.com"]) &&
      length(aws_route53_record.ses_mail_from_mx) == 1 &&
      aws_route53_record.ses_mail_from_mx[0].name == "bounces.mail.communityhub-staging.net" &&
      aws_route53_record.ses_mail_from_mx[0].type == "MX" &&
      aws_route53_record.ses_mail_from_mx[0].ttl == 300 &&
      aws_route53_record.ses_mail_from_mx[0].records == toset(["10 feedback-smtp.ap-southeast-2.amazonses.com"]) &&
      length(aws_route53_record.ses_mail_from_txt) == 1 &&
      aws_route53_record.ses_mail_from_txt[0].name == "bounces.mail.communityhub-staging.net" &&
      aws_route53_record.ses_mail_from_txt[0].type == "TXT" &&
      aws_route53_record.ses_mail_from_txt[0].ttl == 300 &&
      aws_route53_record.ses_mail_from_txt[0].records == toset(["v=spf1 include:amazonses.com ~all"]) &&
      length(aws_route53_record.ses_dmarc_txt) == 1 &&
      aws_route53_record.ses_dmarc_txt[0].name == "_dmarc.mail.communityhub-staging.net" &&
      aws_route53_record.ses_dmarc_txt[0].type == "TXT" &&
      aws_route53_record.ses_dmarc_txt[0].ttl == 300 &&
      aws_route53_record.ses_dmarc_txt[0].records == toset(["v=DMARC1; p=none;"])
    )
    error_message = "staging creates DKIM CNAMEs, MAIL FROM MX/SPF and DMARC TXT records"
  }

  assert {
    condition = (
      length(aws_iam_role_policy.ses_send) == 1 &&
      aws_iam_role_policy.ses_send[0].role == module.envelope.task_role_name &&
      jsondecode(aws_iam_role_policy.ses_send[0].policy).Statement == [
        {
          Effect = "Allow"
          Action = ["ses:SendEmail"]
          Resource = [
            "arn:aws:ses:ap-southeast-2:123456789012:identity/*",
            "arn:aws:ses:ap-southeast-2:123456789012:configuration-set/mock-set"
          ]
          Condition = {
            StringEquals = {
              "ses:FromAddress" = "no-reply@mail.communityhub-staging.net"
            }
          }
        },
        {
          Effect   = "Allow"
          Action   = ["ses:GetAccount"]
          Resource = "*"
        }
      ]
    )
    error_message = "staging attaches exact task role policy for SES send and the sending limits"
  }

  assert {
    condition = (
      length(aws_s3_bucket.proof_inbox) == 1 &&
      aws_s3_bucket.proof_inbox[0].force_destroy == true &&
      aws_s3_bucket.proof_inbox[0].bucket_prefix == "ch-staging-proof-inbox-" &&
      length(aws_s3_bucket_public_access_block.proof_inbox) == 1 &&
      aws_s3_bucket_public_access_block.proof_inbox[0].block_public_acls == true &&
      aws_s3_bucket_public_access_block.proof_inbox[0].block_public_policy == true &&
      aws_s3_bucket_public_access_block.proof_inbox[0].ignore_public_acls == true &&
      aws_s3_bucket_public_access_block.proof_inbox[0].restrict_public_buckets == true &&
      aws_s3_bucket_ownership_controls.proof_inbox[0].rule[0].object_ownership == "BucketOwnerEnforced" &&
      one(aws_s3_bucket_server_side_encryption_configuration.proof_inbox[0].rule).apply_server_side_encryption_by_default[0].sse_algorithm == "AES256" &&
      one(aws_s3_bucket_lifecycle_configuration.proof_inbox[0].rule).status == "Enabled" &&
      one(aws_s3_bucket_lifecycle_configuration.proof_inbox[0].rule).expiration[0].days == 1
    )
    error_message = "staging proof inbox bucket is private, bucket-owner-enforced, SSE-S3 and expires objects after 1 day"
  }

  assert {
    condition = (
      length(aws_s3_bucket_policy.proof_inbox) == 1 &&
      length(jsondecode(aws_s3_bucket_policy.proof_inbox[0].policy).Statement) == 2 &&
      one([for s in jsondecode(aws_s3_bucket_policy.proof_inbox[0].policy).Statement : s if s.Effect == "Allow"]) == {
        Sid       = "AllowSesPutMail"
        Effect    = "Allow"
        Principal = { Service = "ses.amazonaws.com" }
        Action    = "s3:PutObject"
        Resource  = "arn:aws:s3:::ch-staging-proof-inbox-2026/mail/*"
        Condition = {
          StringEquals = {
            "aws:SourceAccount" = "123456789012"
            "aws:SourceArn"     = "arn:aws:ses:ap-southeast-2:123456789012:receipt-rule-set/ch-staging-proof:receipt-rule/inbox"
          }
        }
      } &&
      one([for s in jsondecode(aws_s3_bucket_policy.proof_inbox[0].policy).Statement : s if s.Effect == "Deny"]) == {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = ["arn:aws:s3:::ch-staging-proof-inbox-2026", "arn:aws:s3:::ch-staging-proof-inbox-2026/*"]
        Condition = {
          Bool = { "aws:SecureTransport" = "false" }
        }
      }
    )
    error_message = "staging proof inbox policy allows only SES PutObject under mail/ for this account and receipt rule, and denies non-TLS"
  }

  assert {
    condition = (
      length(aws_sesv2_email_identity.proof_inbox) == 1 &&
      aws_sesv2_email_identity.proof_inbox[0].email_identity == "inbox.communityhub-staging.net" &&
      length(aws_route53_record.proof_inbox_dkim) == 3 &&
      aws_route53_record.proof_inbox_dkim[0].name == "tok1._domainkey.inbox.communityhub-staging.net" &&
      aws_route53_record.proof_inbox_dkim[0].type == "CNAME" &&
      aws_route53_record.proof_inbox_dkim[0].records == toset(["tok1.dkim.amazonses.com"]) &&
      aws_route53_record.proof_inbox_dkim[2].name == "tok3._domainkey.inbox.communityhub-staging.net" &&
      length(aws_route53_record.proof_inbox_mx) == 1 &&
      aws_route53_record.proof_inbox_mx[0].name == "inbox.communityhub-staging.net" &&
      aws_route53_record.proof_inbox_mx[0].type == "MX" &&
      aws_route53_record.proof_inbox_mx[0].records == toset(["10 inbound-smtp.ap-southeast-2.amazonaws.com"]) &&
      length(aws_ses_receipt_rule_set.proof_inbox) == 1 &&
      aws_ses_receipt_rule_set.proof_inbox[0].rule_set_name == "ch-staging-proof" &&
      length(aws_ses_active_receipt_rule_set.proof_inbox) == 1 &&
      aws_ses_active_receipt_rule_set.proof_inbox[0].rule_set_name == "ch-staging-proof" &&
      length(aws_ses_receipt_rule.proof_inbox) == 1 &&
      aws_ses_receipt_rule.proof_inbox[0].name == "inbox" &&
      aws_ses_receipt_rule.proof_inbox[0].rule_set_name == "ch-staging-proof" &&
      aws_ses_receipt_rule.proof_inbox[0].recipients == toset(["inbox.communityhub-staging.net"]) &&
      aws_ses_receipt_rule.proof_inbox[0].enabled == true &&
      aws_ses_receipt_rule.proof_inbox[0].scan_enabled == true &&
      aws_ses_receipt_rule.proof_inbox[0].tls_policy == "Require" &&
      length(aws_ses_receipt_rule.proof_inbox[0].s3_action) == 1 &&
      one(aws_ses_receipt_rule.proof_inbox[0].s3_action).bucket_name == aws_s3_bucket.proof_inbox[0].id &&
      one(aws_ses_receipt_rule.proof_inbox[0].s3_action).object_key_prefix == "mail/" &&
      one(aws_ses_receipt_rule.proof_inbox[0].s3_action).position == 1
    )
    error_message = "staging proof inbox receives only inbox.<staging zone> mail, scanned, TLS required, into the bucket under mail/, with DKIM and MX records"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].alarm_name == "ch-staging-ses-bounce-rate" &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].namespace == "AWS/SES" &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].metric_name == "Reputation.BounceRate" &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].threshold == 0.02 &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].comparison_operator == "GreaterThanOrEqualToThreshold" &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].statistic == "Average" &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].period == 3600 &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].treat_missing_data == "ignore" &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].alarm_actions == toset([aws_sns_topic.alarms.arn])
    )
    error_message = "the bounce rate alarm goes to the alarms topic at 0.02"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].alarm_name == "ch-staging-ses-complaint-rate" &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].namespace == "AWS/SES" &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].metric_name == "Reputation.ComplaintRate" &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].threshold == 0.001 &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].comparison_operator == "GreaterThanOrEqualToThreshold" &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].statistic == "Average" &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].period == 3600 &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].treat_missing_data == "ignore" &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].alarm_actions == toset([aws_sns_topic.alarms.arn])
    )
    error_message = "the complaint rate alarm goes to the alarms topic at 0.001"
  }

  assert {
    condition = (
      length(regexall("(?m)^\\s*enable_ses\\s*=\\s*true\\s*$", file("${path.module}/env/staging.tfvars"))) == 1 &&
      length(regexall("(?m)^\\s*broadcast_mail_enabled\\s*=\\s*true\\s*$", file("${path.module}/env/staging.tfvars"))) == 1 &&
      length(regexall("(?m)^\\s*bulk_mail_per_second\\s*=\\s*1\\s*$", file("${path.module}/env/staging.tfvars"))) == 1
    )
    error_message = "staging.tfvars turns mail and broadcasts on at one email a second"
  }

}

run "budgets_on" {
  command = plan

  variables {
    aws_region                 = "ap-southeast-2"
    aws_account_id             = "123456789012"
    environment                = "staging"
    enable_ses                 = true
    enable_budgets             = true
    alert_email                = "alerts@example.com"
    staging_zone_id            = "ZSTAGING"
    create_public_zone         = false
    attach_public_dns          = true
    github_repository_id       = "100000000001"
    github_repository_owner_id = "100000000002"
  }
}

run "staging_endpoint_on" {
  command = plan

  variables {
    aws_region                 = "ap-southeast-2"
    aws_account_id             = "123456789012"
    environment                = "staging"
    enable_ses                 = true
    deletion_protection        = false
    backup_retention_days      = 0
    enable_kms_endpoint        = true
    alert_email                = "alerts@example.com"
    staging_zone_id            = "ZSTAGING"
    create_public_zone         = false
    attach_public_dns          = true
    github_repository_id       = "100000000001"
    github_repository_owner_id = "100000000002"
  }

  override_resource {
    target = module.envelope.aws_vpc_endpoint.kms[0]
    values = {
      id = "vpce-mock"
    }
    override_during = plan
  }

  assert {
    condition     = module.envelope.endpoint_id == "vpce-mock"
    error_message = "envelope endpoint id must be the mocked VPC endpoint id"
  }

  assert {
    condition = alltrue([
      for statement in jsondecode(output.envelope_key_policy).Statement :
      statement.Condition.StringEquals["aws:SourceVpce"] == "vpce-mock"
      if contains(["GenerateDataKeyOrg", "GenerateDataKeyIdentity", "DecryptOrg", "DecryptIdentity"], statement.Sid)
    ])
    error_message = "cryptographic statements must bind aws:SourceVpce to the VPC endpoint"
  }
}

run "prod_tfvars" {
  command = plan

  variables {
    aws_region            = "ap-southeast-2"
    aws_account_id        = "123456789012"
    environment           = "prod"
    deletion_protection   = true
    backup_retention_days = 7
    enable_kms_endpoint   = true
    alert_email           = "alerts@example.com"
    create_public_zone    = true
    attach_public_dns     = false
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.billing
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:billing"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.giving
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:giving"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.rate_limit
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:rate-limit"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.turnstile
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:turnstile"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.push
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:push"
    }
    override_during = plan
  }

  assert {
    condition     = length(regexall("(?m)^\\s*environment\\s*=\\s*\"prod\"", file("${path.module}/env/prod.tfvars"))) > 0
    error_message = "env/prod.tfvars must set environment = \"prod\""
  }

  assert {
    condition     = length(regexall("(?m)^\\s*backup_retention_days\\s*=\\s*30\\s*$", file("${path.module}/env/prod.tfvars"))) == 1
    error_message = "env/prod.tfvars must set backup_retention_days = 30"
  }

  assert {
    condition = (
      module.db_secrets.billing_secret_arn == "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:billing" &&
      !strcontains(regex("db_secret_arns\\s*=\\s*\\[[^\\]]*\\]", file("${path.module}/main.tf")), "billing") &&
      length(regexall("(?m)^\\s*billing_secret_arn\\s*=\\s*module\\.db_secrets\\.billing_secret_arn\\s*$", file("${path.module}/main.tf"))) == 2
    )
    error_message = "billing secret must exist, not be in db_secret_arns, and be passed to envelope and ingress"
  }

  assert {
    condition = (
      module.db_secrets.giving_secret_arn == "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:giving" &&
      !strcontains(regex("db_secret_arns\\s*=\\s*\\[[^\\]]*\\]", file("${path.module}/main.tf")), "giving") &&
      length(regexall("(?m)^\\s*giving_secret_arn\\s*=\\s*module\\.db_secrets\\.giving_secret_arn\\s*$", file("${path.module}/main.tf"))) == 2
    )
    error_message = "giving secret must exist, not be in db_secret_arns, and be passed to envelope and ingress"
  }

  assert {
    condition     = length(regexall("(?m)^\\s*enable_kms_endpoint\\s*=\\s*true", file("${path.module}/env/prod.tfvars"))) > 0
    error_message = "env/prod.tfvars must set enable_kms_endpoint = true"
  }

  assert {
    condition     = module.ingress.api_hostname == "au.api.communityhub.one" && module.ingress.ecs_service_desired_count == 0
    error_message = "production root creates hostnames for communityhub.one and plans no ECS service"
  }

  assert {
    condition = (
      length(aws_iam_openid_connect_provider.github) == 0 &&
      length(aws_iam_role.image_publish) == 0 &&
      length(aws_iam_role_policy.image_publish) == 0
    )
    error_message = "prod plans no image publish provider or role"
  }

  assert {
    condition = (
      length(module.admin_static) == 0 &&
      length(aws_iam_role.admin_publish) == 0 &&
      length(aws_iam_role_policy.admin_publish) == 0
    )
    error_message = "prod plans no admin shell and no admin publish role"
  }

  assert {
    condition = (
      length(aws_sesv2_configuration_set.mail) == 0 &&
      length(aws_sesv2_email_identity.mail) == 0 &&
      length(aws_sesv2_email_identity_mail_from_attributes.mail) == 0 &&
      length(aws_route53_record.ses_dkim) == 0 &&
      length(aws_route53_record.ses_mail_from_mx) == 0 &&
      length(aws_route53_record.ses_mail_from_txt) == 0 &&
      length(aws_route53_record.ses_dmarc_txt) == 0 &&
      length(aws_iam_role_policy.ses_send) == 0
    )
    error_message = "prod plans no SES resource, DNS records or send policy"
  }

  assert {
    condition = (
      length(aws_s3_bucket.proof_inbox) == 0 &&
      length(aws_s3_bucket_public_access_block.proof_inbox) == 0 &&
      length(aws_s3_bucket_ownership_controls.proof_inbox) == 0 &&
      length(aws_s3_bucket_server_side_encryption_configuration.proof_inbox) == 0 &&
      length(aws_s3_bucket_lifecycle_configuration.proof_inbox) == 0 &&
      length(aws_s3_bucket_policy.proof_inbox) == 0 &&
      length(aws_sesv2_email_identity.proof_inbox) == 0 &&
      length(aws_route53_record.proof_inbox_dkim) == 0 &&
      length(aws_route53_record.proof_inbox_mx) == 0 &&
      length(aws_ses_receipt_rule_set.proof_inbox) == 0 &&
      length(aws_ses_active_receipt_rule_set.proof_inbox) == 0 &&
      length(aws_ses_receipt_rule.proof_inbox) == 0
    )
    error_message = "prod plans no proof inbox bucket, identity, DNS records or receipt rules"
  }

  assert {
    condition = (
      length(aws_cloudwatch_metric_alarm.ses_reputation) == 0
    )
    error_message = "prod with SES off plans no reputation alarm"
  }

  assert {
    condition     = length(regexall("(?m)^\\s*enable_ses\\s*=\\s*false\\s*$", file("${path.module}/env/prod.tfvars"))) == 1
    error_message = "env/prod.tfvars must set enable_ses = false"
  }

  assert {
    condition = (
      var.enable_ses == false &&
      var.broadcast_mail_enabled == false &&
      !strcontains(file("${path.module}/env/prod.tfvars"), "broadcast_mail_enabled")
    )
    error_message = "broadcast mail defaults to off and prod.tfvars does not mention it"
  }
}

run "prod_ses_on" {
  command = plan

  variables {
    aws_region            = "ap-southeast-2"
    aws_account_id        = "123456789012"
    environment           = "prod"
    deletion_protection   = true
    backup_retention_days = 7
    enable_kms_endpoint   = true
    alert_email           = "alerts@example.com"
    create_public_zone    = true
    attach_public_dns     = false
    enable_ses            = true
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.billing
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:billing"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.giving
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:giving"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.rate_limit
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:rate-limit"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.turnstile
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:turnstile"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.push
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:push"
    }
    override_during = plan
  }

  override_resource {
    target = module.ingress.aws_route53_zone.public[0]
    values = {
      zone_id = "ZPRODMOCK"
    }
    override_during = plan
  }

  assert {
    condition = (
      length(aws_sesv2_configuration_set.mail) == 1 &&
      length(aws_sesv2_email_identity.mail) == 1 &&
      length(aws_sesv2_email_identity_mail_from_attributes.mail) == 1 &&
      length(aws_route53_record.ses_dkim) == 3 &&
      length(aws_route53_record.ses_mail_from_mx) == 1 &&
      length(aws_route53_record.ses_mail_from_txt) == 1 &&
      length(aws_route53_record.ses_dmarc_txt) == 1 &&
      length(aws_iam_role_policy.ses_send) == 1 &&
      length(aws_cloudwatch_metric_alarm.ses_reputation) == 2
    )
    error_message = "prod with SES on plans the same mail set as staging"
  }

  assert {
    condition = (
      aws_sesv2_email_identity.mail[0].email_identity == "mail.communityhub.one" &&
      alltrue([for r in concat(
        aws_route53_record.ses_dkim[*], aws_route53_record.ses_mail_from_mx[*],
        aws_route53_record.ses_mail_from_txt[*], aws_route53_record.ses_dmarc_txt[*]
      ) : r.zone_id == "ZPRODMOCK" && endswith(r.name, "mail.communityhub.one")])
    )
    error_message = "prod mail records go in the zone the cell creates"
  }

  assert {
    condition = (
      length(aws_s3_bucket.proof_inbox) == 0 &&
      length(aws_sesv2_email_identity.proof_inbox) == 0 &&
      length(aws_route53_record.proof_inbox_dkim) == 0 &&
      length(aws_route53_record.proof_inbox_mx) == 0 &&
      length(aws_ses_receipt_rule_set.proof_inbox) == 0 &&
      length(aws_ses_active_receipt_rule_set.proof_inbox) == 0 &&
      length(aws_ses_receipt_rule.proof_inbox) == 0
    )
    error_message = "prod with SES on still plans no proof inbox"
  }

  assert {
    condition = jsondecode(aws_iam_role_policy.ses_send[0].policy).Statement == [
      {
        Effect = "Allow"
        Action = ["ses:SendEmail"]
        Resource = [
          "arn:aws:ses:ap-southeast-2:123456789012:identity/*",
          "arn:aws:ses:ap-southeast-2:123456789012:configuration-set/mock-set",
        ]
        Condition = {
          StringEquals = {
            "ses:FromAddress" = "no-reply@mail.communityhub.one"
          }
        }
      },
      {
        Effect   = "Allow"
        Action   = ["ses:GetAccount"]
        Resource = "*"
      },
    ]
    error_message = "the send policy names the identities, the configuration set and the one sender, and reads only the sending limits besides"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].alarm_name == "ch-prod-ses-bounce-rate" &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].namespace == "AWS/SES" &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].metric_name == "Reputation.BounceRate" &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].threshold == 0.02 &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].comparison_operator == "GreaterThanOrEqualToThreshold" &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].statistic == "Average" &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].period == 3600 &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].treat_missing_data == "ignore" &&
      aws_cloudwatch_metric_alarm.ses_reputation["bounce"].alarm_actions == toset([aws_sns_topic.alarms.arn])
    )
    error_message = "the bounce rate alarm goes to the alarms topic at 0.02"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].alarm_name == "ch-prod-ses-complaint-rate" &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].namespace == "AWS/SES" &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].metric_name == "Reputation.ComplaintRate" &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].threshold == 0.001 &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].comparison_operator == "GreaterThanOrEqualToThreshold" &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].statistic == "Average" &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].period == 3600 &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].treat_missing_data == "ignore" &&
      aws_cloudwatch_metric_alarm.ses_reputation["complaint"].alarm_actions == toset([aws_sns_topic.alarms.arn])
    )
    error_message = "the complaint rate alarm goes to the alarms topic at 0.001"
  }
}

run "prod_endpoint_off_fails" {
  command = plan

  variables {
    aws_region            = "ap-southeast-2"
    aws_account_id        = "123456789012"
    environment           = "prod"
    enable_kms_endpoint   = false
    deletion_protection   = true
    backup_retention_days = 7
    alert_email           = "alerts@example.com"
    create_public_zone    = true
    attach_public_dns     = false
  }

  expect_failures = [
    check.prod_kms_endpoint,
    terraform_data.prod_kms_endpoint,
  ]
}

run "wrong_region_fails" {
  command = plan

  variables {
    aws_region                 = "us-east-1"
    aws_account_id             = "123456789012"
    environment                = "staging"
    enable_ses                 = true
    alert_email                = "alerts@example.com"
    staging_zone_id            = "ZSTAGING"
    create_public_zone         = false
    attach_public_dns          = true
    github_repository_id       = "100000000001"
    github_repository_owner_id = "100000000002"
  }

  expect_failures = [var.aws_region]
}

run "staging_without_zone_id_fails" {
  command = plan

  variables {
    aws_region                 = "ap-southeast-2"
    aws_account_id             = "123456789012"
    environment                = "staging"
    enable_ses                 = true
    deletion_protection        = false
    backup_retention_days      = 0
    alert_email                = "alerts@example.com"
    staging_zone_id            = null
    create_public_zone         = false
    attach_public_dns          = false
    github_repository_id       = "100000000001"
    github_repository_owner_id = "100000000002"
  }

  expect_failures = [
    check.staging_zone,
    terraform_data.staging_zone,
  ]
}

run "staging_image_set" {
  command = plan

  variables {
    aws_region                  = "ap-southeast-2"
    aws_account_id              = "123456789012"
    environment                 = "staging"
    enable_ses                  = true
    broadcast_mail_enabled      = true
    deletion_protection         = false
    backup_retention_days       = 0
    alert_email                 = "alerts@example.com"
    staging_zone_id             = "ZSTAGING"
    create_public_zone          = false
    attach_public_dns           = true
    desired_count               = 0
    service_image               = "123456789012.dkr.ecr.ap-southeast-2.amazonaws.com/ch-staging/service@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    github_repository_id        = "100000000001"
    support_requests_enabled    = true
    form_uploads_enabled        = true
    form_mail_enabled           = true
    record_reminders_enabled    = true
    volunteer_reminders_enabled = true
    membership_emails_enabled   = true
    membership_payments_enabled = true
    shop_emails_enabled         = true
    shop_payments_enabled       = true
    github_repository_owner_id  = "100000000002"
  }

  override_resource {
    target = module.files.aws_s3_bucket.files
    values = {
      bucket = "ch-staging-files-20260101000000000000000001"
    }
    override_during = plan
  }

  override_resource {
    target = module.files.aws_s3_bucket.public
    values = {
      bucket = "ch-staging-public-files-20260101000000000000000002"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.app
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:app"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.identity
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:identity"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.platform
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:platform"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.billing
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:billing"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.giving
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:giving"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.rate_limit
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:rate-limit"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.turnstile
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:turnstile"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.push
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:push"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_kms_key.secrets
    values = {
      arn = "arn:aws:kms:ap-southeast-2:123456789012:key/role-secrets"
    }
    override_during = plan
  }

  override_resource {
    target = module.kms.aws_kms_key.storage
    values = {
      arn = "arn:aws:kms:ap-southeast-2:123456789012:key/storage"
    }
    override_during = plan
  }

  override_resource {
    target = module.envelope.aws_kms_key.envelope
    values = {
      arn = "arn:aws:kms:ap-southeast-2:123456789012:key/envelope"
    }
    override_during = plan
  }

  override_resource {
    target = aws_iam_role.db_ops_execution
    values = {
      id  = "role-db-ops-execution"
      arn = "arn:aws:iam::123456789012:role/db-ops-execution"
    }
    override_during = plan
  }

  override_resource {
    target = aws_iam_role.db_ops_task
    values = {
      id  = "role-db-ops-task"
      arn = "arn:aws:iam::123456789012:role/db-ops-task"
    }
    override_during = plan
  }

  override_resource {
    target = module.ingress.aws_ecr_repository.service
    values = {
      arn = "arn:aws:ecr:ap-southeast-2:123456789012:repository/ch-staging/service"
    }
    override_during = plan
  }

  assert {
    condition     = module.ingress.ecs_service_desired_count == 0 && length(module.ingress.task_subnet_ids) == 1
    error_message = "a set staging image plans desired count 0 and one task subnet"
  }

  assert {
    condition     = length(aws_ecs_task_definition.db_ops) == 1 && length(aws_iam_role.db_ops_execution) == 1 && length(aws_iam_role.db_ops_task) == 1
    error_message = "a set image with the database on plans the ops task and both roles"
  }

  assert {
    condition = (
      aws_iam_role_policy.db_ops_execution[0].role == aws_iam_role.db_ops_execution[0].id &&
      length(aws_iam_role.db_ops_task[0].inline_policy) == 0 &&
      !strcontains(file("${path.module}/main.tf"), "managed_policy_arns") &&
      length(regexall("aws_iam_role\\.db_ops_task\\[0\\]\\.(id|name)", file("${path.module}/main.tf"))) == 0 &&
      !strcontains(file("${path.module}/main.tf"), "aws_iam_role_policy_attachment")
    )
    error_message = "the ops execution policy attaches only to the execution role, and the task role has no policy"
  }

  assert {
    condition = (
      length([
        for statement in jsondecode(aws_iam_role_policy.db_ops_execution[0].policy).Statement :
        statement
        if contains(tolist(statement.Action), "secretsmanager:GetSecretValue")
      ]) == 1 &&
      toset(one([
        for statement in jsondecode(aws_iam_role_policy.db_ops_execution[0].policy).Statement :
        statement.Resource
        if contains(tolist(statement.Action), "secretsmanager:GetSecretValue")
        ])) == toset([
        module.rds[0].master_user_secret_arn,
        module.db_secrets.app_secret_arn,
        module.db_secrets.identity_secret_arn,
        module.db_secrets.platform_secret_arn,
      ]) &&
      length([
        for statement in jsondecode(aws_iam_role_policy.db_ops_execution[0].policy).Statement :
        statement
        if contains(tolist(statement.Action), "kms:Decrypt")
      ]) == 1 &&
      one([
        for statement in jsondecode(aws_iam_role_policy.db_ops_execution[0].policy).Statement :
        statement.Resource
        if contains(tolist(statement.Action), "kms:Decrypt")
      ]) == module.db_secrets.key_arn &&
      !strcontains(aws_iam_role_policy.db_ops_execution[0].policy, module.kms.key_arn) &&
      !strcontains(aws_iam_role_policy.db_ops_execution[0].policy, module.envelope.key_arn) &&
      one([
        for statement in jsondecode(aws_iam_role_policy.db_ops_execution[0].policy).Statement :
        statement.Resource
        if contains(tolist(statement.Action), "ecr:GetAuthorizationToken")
      ]) == "*" &&
      one([
        for statement in jsondecode(aws_iam_role_policy.db_ops_execution[0].policy).Statement :
        statement.Resource
        if contains(tolist(statement.Action), "ecr:BatchGetImage")
      ]) == module.ingress.repository_arn &&
      one([
        for statement in jsondecode(aws_iam_role_policy.db_ops_execution[0].policy).Statement :
        statement
        if contains(tolist(statement.Action), "logs:CreateLogStream")
      ]).Action == ["logs:CreateLogStream", "logs:PutLogEvents"] &&
      one([
        for statement in jsondecode(aws_iam_role_policy.db_ops_execution[0].policy).Statement :
        statement
        if contains(tolist(statement.Action), "logs:CreateLogStream")
      ]).Resource == ["arn:aws:logs:ap-southeast-2:123456789012:log-group:/community-hub/ch-staging/service:*"]
    )
    error_message = "the ops execution role reads the four secrets, decrypts only the role-secrets key, and pulls the one repository"
  }

  assert {
    condition = (
      aws_ecs_task_definition.db_ops[0].family == "ch-staging-db-ops" &&
      aws_ecs_task_definition.db_ops[0].cpu == "256" &&
      aws_ecs_task_definition.db_ops[0].memory == "512" &&
      aws_ecs_task_definition.db_ops[0].runtime_platform[0].cpu_architecture == "ARM64" &&
      jsondecode(aws_ecs_task_definition.db_ops[0].container_definitions)[0].command == ["node", "/app/db-bootstrap.js"] &&
      jsondecode(aws_ecs_task_definition.db_ops[0].container_definitions)[0].image == var.service_image &&
      jsondecode(aws_ecs_task_definition.db_ops[0].container_definitions)[0].user == "node" &&
      jsondecode(aws_ecs_task_definition.db_ops[0].container_definitions)[0].readonlyRootFilesystem == true &&
      length(try(jsondecode(aws_ecs_task_definition.db_ops[0].container_definitions)[0].portMappings, [])) == 0 &&
      length([
        for mount in jsondecode(aws_ecs_task_definition.db_ops[0].container_definitions)[0].mountPoints :
        mount if mount.containerPath == "/tmp" && mount.readOnly == false
      ]) == 1 &&
      [for item in jsondecode(aws_ecs_task_definition.db_ops[0].container_definitions)[0].environment : item.name] == ["PGHOST", "PGPORT", "PGDATABASE", "PGUSER"] &&
      alltrue([
        for item in jsondecode(aws_ecs_task_definition.db_ops[0].container_definitions)[0].environment :
        !strcontains(item.value, "arn:")
      ]) &&
      one([
        for item in jsondecode(aws_ecs_task_definition.db_ops[0].container_definitions)[0].environment :
        item.value if item.name == "PGUSER"
      ]) == "postgres" &&
      [for secret in jsondecode(aws_ecs_task_definition.db_ops[0].container_definitions)[0].secrets : secret.name] == ["PGPASSWORD_MASTER", "PGPASSWORD_APP", "PGPASSWORD_IDENTITY", "PGPASSWORD_PLATFORM"] &&
      one([
        for secret in jsondecode(aws_ecs_task_definition.db_ops[0].container_definitions)[0].secrets :
        secret.valueFrom if secret.name == "PGPASSWORD_MASTER"
      ]) == "${module.rds[0].master_user_secret_arn}:password::" &&
      one([
        for secret in jsondecode(aws_ecs_task_definition.db_ops[0].container_definitions)[0].secrets :
        secret.valueFrom if secret.name == "PGPASSWORD_APP"
      ]) == module.db_secrets.app_secret_arn &&
      jsondecode(aws_ecs_task_definition.db_ops[0].container_definitions)[0].logConfiguration.options["awslogs-stream-prefix"] == "db-ops"
    )
    error_message = "the ops container runs db-bootstrap.js with passwords injected and no secret ARN in the environment"
  }

  assert {
    condition = (
      module.ingress.service_environment["MAIL_FROM_ADDRESS"] == "no-reply@mail.communityhub-staging.net" &&
      module.ingress.service_environment["SES_CONFIGURATION_SET"] == "ch-staging-mail"
    )
    error_message = "staging service environment contains derived MAIL_FROM_ADDRESS and SES_CONFIGURATION_SET"
  }

  assert {
    condition     = module.ingress.service_environment["PROOF_INBOX_DOMAIN"] == "inbox.communityhub-staging.net"
    error_message = "the staging service environment carries the proof inbox domain"
  }

  assert {
    condition     = module.ingress.service_environment["SUPPORT_REQUESTS_ENABLED"] == "true"
    error_message = "the staging region passes support_requests_enabled through to SUPPORT_REQUESTS_ENABLED"
  }

  assert {
    condition     = module.ingress.service_environment["FORM_MAIL_ENABLED"] == "true"
    error_message = "the staging region passes form_mail_enabled through to FORM_MAIL_ENABLED"
  }

  assert {
    condition     = module.ingress.service_environment["RETENTION_JOB_ENABLED"] == "true"
    error_message = "a staging task carries RETENTION_JOB_ENABLED = true"
  }

  assert {
    condition     = module.ingress.service_environment["RECORD_REMINDERS_ENABLED"] == "true"
    error_message = "the staging region passes record_reminders_enabled through to RECORD_REMINDERS_ENABLED"
  }

  assert {
    condition     = module.ingress.service_environment["VOLUNTEER_REMINDERS_ENABLED"] == "true"
    error_message = "the staging region passes volunteer_reminders_enabled through to VOLUNTEER_REMINDERS_ENABLED"
  }

  assert {
    condition     = module.ingress.service_environment["MEMBERSHIP_EMAILS_ENABLED"] == "true"
    error_message = "the staging region passes membership_emails_enabled through to MEMBERSHIP_EMAILS_ENABLED"
  }

  assert {
    condition     = module.ingress.service_environment["MEMBERSHIP_PAYMENTS_ENABLED"] == "true"
    error_message = "the region passes membership_payments_enabled through to MEMBERSHIP_PAYMENTS_ENABLED"
  }

  assert {
    condition     = module.ingress.service_environment["SHOP_EMAILS_ENABLED"] == "true"
    error_message = "the region passes shop_emails_enabled through to SHOP_EMAILS_ENABLED"
  }

  assert {
    condition     = module.ingress.service_environment["SHOP_PAYMENTS_ENABLED"] == "true"
    error_message = "the region passes shop_payments_enabled through to SHOP_PAYMENTS_ENABLED"
  }

  assert {
    condition     = module.ingress.service_environment["FORM_UPLOADS_ENABLED"] == "true"
    error_message = "the staging region passes form_uploads_enabled through to FORM_UPLOADS_ENABLED"
  }

  assert {
    condition = (
      module.ingress.service_environment["BILLING_SECRET_ARN"] == module.db_secrets.billing_secret_arn &&
      module.ingress.service_environment["ADMIN_ORIGIN"] == "https://admin.communityhub-staging.net"
    )
    error_message = "staging service environment contains BILLING_SECRET_ARN and ADMIN_ORIGIN"
  }

  assert {
    condition     = module.ingress.service_environment["GIVING_SECRET_ARN"] == module.db_secrets.giving_secret_arn
    error_message = "staging service environment contains GIVING_SECRET_ARN"
  }

  assert {
    condition = (
      module.ingress.service_environment["FILES_BUCKET"] == module.files.bucket_name &&
      module.ingress.service_environment["FILES_BUCKET"] == "ch-staging-files-20260101000000000000000001" &&
      module.ingress.service_environment["PUBLIC_FILES_BUCKET"] == module.files.public_bucket_name &&
      module.files.public_bucket_name == "ch-staging-public-files-20260101000000000000000002" &&
      module.ingress.service_environment["PUBLIC_FILES_BASE_URL"] == "https://files.communityhub-staging.net" &&
      module.ingress.service_environment["PUBLIC_FILES_DISTRIBUTION_ID"] == "E123MOCKFILES"
    )
    error_message = "staging service environment names the file buckets, the public base URL and the distribution"
  }

  assert {
    condition = (
      aws_iam_role_policy.files.policy == module.files.task_policy &&
      aws_iam_role_policy.files.role == module.envelope.task_role_name &&
      strcontains(aws_iam_role_policy.files.policy, "arn:aws:cloudfront::123456789012:distribution/E123MOCKFILES") &&
      length(regexall("resource \"aws_iam_role_policy\" \"files\"", file("${path.module}/main.tf"))) == 1
    )
    error_message = "the service task role gets the files policy and nothing else from this module"
  }

  assert {
    condition = (
      module.ingress.service_environment["BROADCAST_MAIL_ENABLED"] == "true" &&
      module.ingress.service_environment["BULK_MAIL_PER_SECOND"] == "1"
    )
    error_message = "the staging task carries the two bulk mail settings"
  }
}

run "prod_image_set" {
  command = plan

  variables {
    aws_region            = "ap-southeast-2"
    aws_account_id        = "123456789012"
    environment           = "prod"
    deletion_protection   = true
    backup_retention_days = 7
    enable_kms_endpoint   = true
    alert_email           = "alerts@example.com"
    create_public_zone    = true
    attach_public_dns     = false
    desired_count         = 0
    service_image         = "123456789012.dkr.ecr.ap-southeast-2.amazonaws.com/ch-prod/service@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
  }

  override_resource {
    target = module.files.aws_s3_bucket.files
    values = {
      bucket = "ch-prod-files-20260101000000000000000001"
    }
    override_during = plan
  }

  override_resource {
    target = module.files.aws_s3_bucket.public
    values = {
      bucket = "ch-prod-public-files-20260101000000000000000002"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.app
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:app"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.identity
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:identity"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.platform
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:platform"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.billing
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:billing"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.giving
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:giving"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.rate_limit
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:rate-limit"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.turnstile
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:turnstile"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_secretsmanager_secret.push
    values = {
      arn = "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:push"
    }
    override_during = plan
  }

  override_resource {
    target = module.db_secrets.aws_kms_key.secrets
    values = {
      arn = "arn:aws:kms:ap-southeast-2:123456789012:key/role-secrets"
    }
    override_during = plan
  }

  override_resource {
    target = module.kms.aws_kms_key.storage
    values = {
      arn = "arn:aws:kms:ap-southeast-2:123456789012:key/storage"
    }
    override_during = plan
  }

  override_resource {
    target = module.envelope.aws_kms_key.envelope
    values = {
      arn = "arn:aws:kms:ap-southeast-2:123456789012:key/envelope"
    }
    override_during = plan
  }

  override_resource {
    target = aws_iam_role.db_ops_execution
    values = {
      id  = "role-db-ops-execution"
      arn = "arn:aws:iam::123456789012:role/db-ops-execution"
    }
    override_during = plan
  }

  override_resource {
    target = aws_iam_role.db_ops_task
    values = {
      id  = "role-db-ops-task"
      arn = "arn:aws:iam::123456789012:role/db-ops-task"
    }
    override_during = plan
  }

  override_resource {
    target = module.ingress.aws_ecr_repository.service
    values = {
      arn = "arn:aws:ecr:ap-southeast-2:123456789012:repository/ch-staging/service"
    }
    override_during = plan
  }

  assert {
    condition     = module.ingress.service_environment["SUPPORT_REQUESTS_ENABLED"] == "false"
    error_message = "a prod task carries SUPPORT_REQUESTS_ENABLED = false"
  }

  assert {
    condition     = var.enable_turnstile == false
    error_message = "production leaves Turnstile off by default"
  }

  assert {
    condition     = module.ingress.service_environment["FORM_MAIL_ENABLED"] == "false"
    error_message = "a prod task carries FORM_MAIL_ENABLED = false"
  }

  assert {
    condition     = module.ingress.service_environment["RETENTION_JOB_ENABLED"] == "true"
    error_message = "a prod task carries RETENTION_JOB_ENABLED = true"
  }

  assert {
    condition     = module.ingress.service_environment["RECORD_REMINDERS_ENABLED"] == "false"
    error_message = "a prod task carries RECORD_REMINDERS_ENABLED = false"
  }

  assert {
    condition     = module.ingress.service_environment["VOLUNTEER_REMINDERS_ENABLED"] == "false"
    error_message = "a prod task carries VOLUNTEER_REMINDERS_ENABLED = false"
  }

  assert {
    condition     = module.ingress.service_environment["MEMBERSHIP_EMAILS_ENABLED"] == "false"
    error_message = "a prod task carries MEMBERSHIP_EMAILS_ENABLED = false"
  }

  assert {
    condition     = module.ingress.service_environment["MEMBERSHIP_PAYMENTS_ENABLED"] == "false"
    error_message = "a prod task carries MEMBERSHIP_PAYMENTS_ENABLED = false"
  }

  assert {
    condition     = module.ingress.service_environment["SHOP_EMAILS_ENABLED"] == "false"
    error_message = "a prod task carries SHOP_EMAILS_ENABLED = false"
  }

  assert {
    condition     = module.ingress.service_environment["SHOP_PAYMENTS_ENABLED"] == "false"
    error_message = "a prod task carries SHOP_PAYMENTS_ENABLED = false"
  }

  assert {
    condition     = module.ingress.service_environment["FORM_UPLOADS_ENABLED"] == "false"
    error_message = "a prod task carries FORM_UPLOADS_ENABLED = false"
  }

  assert {
    condition     = !contains(keys(module.ingress.service_environment), "PROOF_INBOX_DOMAIN")
    error_message = "the prod service environment never carries PROOF_INBOX_DOMAIN"
  }

  assert {
    condition     = length(module.ingress.task_subnet_ids) == 2
    error_message = "a set production image plans both public subnets"
  }

  assert {
    condition     = length(aws_ecs_task_definition.db_ops) == 1
    error_message = "a set production image plans the ops task"
  }

  assert {
    condition = (
      length(module.ingress.service_environment) == 38 &&
      contains(keys(module.ingress.service_environment), "COMMUNITY_HOST_ZONE") &&
      !contains(keys(module.ingress.service_environment), "MAIL_FROM_ADDRESS") &&
      !contains(keys(module.ingress.service_environment), "SES_CONFIGURATION_SET")
    )
    error_message = "prod service environment has 38 entries, including COMMUNITY_HOST_ZONE, and neither mail variable"
  }

  assert {
    condition = (
      module.ingress.service_environment["BILLING_SECRET_ARN"] == module.db_secrets.billing_secret_arn &&
      module.ingress.service_environment["ADMIN_ORIGIN"] == "https://admin.communityhub.one"
    )
    error_message = "prod service environment contains BILLING_SECRET_ARN and ADMIN_ORIGIN"
  }

  assert {
    condition     = module.ingress.service_environment["GIVING_SECRET_ARN"] == module.db_secrets.giving_secret_arn
    error_message = "prod service environment contains GIVING_SECRET_ARN"
  }

  assert {
    condition = (
      module.ingress.service_environment["FILES_BUCKET"] == "ch-prod-files-20260101000000000000000001" &&
      module.ingress.service_environment["PUBLIC_FILES_BUCKET"] == module.files.public_bucket_name &&
      module.files.public_bucket_name == "ch-prod-public-files-20260101000000000000000002" &&
      module.ingress.service_environment["PUBLIC_FILES_BASE_URL"] == "https://files.communityhub.one" &&
      module.ingress.service_environment["PUBLIC_FILES_DISTRIBUTION_ID"] == "E123MOCKFILES" &&
      aws_iam_role_policy.files.policy == module.files.task_policy
    )
    error_message = "prod service environment names the file buckets, the public base URL and the distribution"
  }

  assert {
    condition     = module.ingress.service_environment["BROADCAST_MAIL_ENABLED"] == "false"
    error_message = "a prod task carries BROADCAST_MAIL_ENABLED = false"
  }
}

run "database_off" {
  command = plan

  variables {
    aws_region                 = "ap-southeast-2"
    aws_account_id             = "123456789012"
    environment                = "staging"
    enable_ses                 = true
    deletion_protection        = false
    backup_retention_days      = 0
    alert_email                = "alerts@example.com"
    staging_zone_id            = "ZSTAGING"
    create_public_zone         = false
    attach_public_dns          = true
    enable_database            = false
    enable_budgets             = true
    desired_count              = 0
    github_repository_id       = "100000000001"
    github_repository_owner_id = "100000000002"
  }

  assert {
    condition     = length(module.rds) == 0
    error_message = "parking removes the RDS module"
  }

  assert {
    condition     = module.ingress.ecs_service_desired_count == 0
    error_message = "re-park values plan no ECS service"
  }

  assert {
    condition     = length(aws_ecs_task_definition.db_ops) == 0 && length(aws_iam_role.db_ops_execution) == 0
    error_message = "a parked database plans no ops task"
  }

  assert {
    condition     = output.rds_hostname == null
    error_message = "rds_hostname is null when the database is off"
  }

  assert {
    condition     = aws_sns_topic.alarms.name == "ch-staging-alarms"
    error_message = "the alarms topic stays when the database is parked"
  }

  assert {
    condition     = aws_sns_topic.alarms.tags["environment"] == "staging" && aws_sns_topic.alarms.tags["project"] == "community-hub"
    error_message = "the alarms topic carries environment and project"
  }

  assert {
    condition     = aws_sns_topic.alarms.kms_master_key_id == null
    error_message = "alarm SNS topic must not use a KMS key"
  }

  assert {
    condition     = aws_sns_topic_subscription.alarms.endpoint == "alerts@example.com"
    error_message = "the email subscription stays when the database is parked"
  }

  assert {
    condition     = aws_cloudwatch_log_metric_filter.missing_hostname_header.pattern == "{ $.reason = \"missing_hostname_header\" }"
    error_message = "the hostname filter matches the reason field"
  }

  assert {
    condition = (
      aws_cloudwatch_metric_alarm.missing_hostname_header.comparison_operator == "GreaterThanOrEqualToThreshold" &&
      aws_cloudwatch_metric_alarm.missing_hostname_header.threshold == 1 &&
      aws_cloudwatch_metric_alarm.missing_hostname_header.period == 300 &&
      aws_cloudwatch_metric_alarm.missing_hostname_header.evaluation_periods == 1 &&
      aws_cloudwatch_metric_alarm.missing_hostname_header.statistic == "Sum" &&
      aws_cloudwatch_metric_alarm.missing_hostname_header.treat_missing_data == "notBreaching" &&
      aws_cloudwatch_metric_alarm.missing_hostname_header.alarm_actions == toset([aws_sns_topic.alarms.arn]) &&
      aws_cloudwatch_metric_alarm.missing_hostname_header.tags["environment"] == "staging" &&
      aws_cloudwatch_metric_alarm.missing_hostname_header.tags["project"] == "community-hub"
    )
    error_message = "the hostname alarm must match the spec"
  }

  assert {
    condition     = module.budgets.budget_name == "ch-staging-cost"
    error_message = "the park plan creates the staging budget"
  }

  assert {
    condition = (
      !strcontains(file("${path.module}/env/staging.tfvars"), "service_image") &&
      !strcontains(file("${path.module}/env/staging.tfvars"), "enable_kms_endpoint")
    )
    error_message = "committed staging tfvars must not set service_image or enable_kms_endpoint"
  }
}

run "prod_database_off_fails" {
  command = plan

  variables {
    aws_region            = "ap-southeast-2"
    aws_account_id        = "123456789012"
    environment           = "prod"
    enable_database       = false
    enable_kms_endpoint   = true
    deletion_protection   = true
    backup_retention_days = 7
    alert_email           = "alerts@example.com"
    create_public_zone    = true
    attach_public_dns     = false
  }

  expect_failures = [
    check.prod_database,
    terraform_data.prod_database,
  ]
}

run "image_without_database_fails" {
  command = plan

  variables {
    aws_region                 = "ap-southeast-2"
    aws_account_id             = "123456789012"
    environment                = "staging"
    enable_ses                 = true
    deletion_protection        = false
    backup_retention_days      = 0
    alert_email                = "alerts@example.com"
    staging_zone_id            = "ZSTAGING"
    create_public_zone         = false
    attach_public_dns          = true
    enable_database            = false
    service_image              = "123456789012.dkr.ecr.ap-southeast-2.amazonaws.com/ch-staging/service@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    github_repository_id       = "100000000001"
    github_repository_owner_id = "100000000002"
  }

  override_module {
    target = module.ingress
  }

  expect_failures = [
    check.image_needs_database,
    terraform_data.image_needs_database,
  ]
}

run "staging_unpark" {
  command = plan

  variables {
    aws_region                 = "ap-southeast-2"
    aws_account_id             = "123456789012"
    environment                = "staging"
    enable_ses                 = true
    deletion_protection        = false
    backup_retention_days      = 0
    alert_email                = "alerts@example.com"
    staging_zone_id            = "ZSTAGING"
    create_public_zone         = false
    attach_public_dns          = true
    enable_database            = true
    desired_count              = 1
    service_image              = "123456789012.dkr.ecr.ap-southeast-2.amazonaws.com/ch-staging/service@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    github_repository_id       = "100000000001"
    github_repository_owner_id = "100000000002"
  }

  assert {
    condition     = length(module.rds) == 1
    error_message = "unpark plans the database"
  }

  assert {
    condition     = module.ingress.ecs_service_desired_count == 1
    error_message = "unpark plans the service at count 1"
  }

  assert {
    condition     = length(module.ingress.task_subnet_ids) == 1
    error_message = "unpark plans the staging public subnet"
  }

  assert {
    condition     = length(aws_ecs_task_definition.db_ops) == 1
    error_message = "unpark plans the ops task"
  }

  assert {
    condition     = module.envelope.endpoint_id == null
    error_message = "unpark leaves the KMS endpoint off"
  }
}

run "staging_image_null" {
  command = plan

  variables {
    aws_region                 = "ap-southeast-2"
    aws_account_id             = "123456789012"
    environment                = "staging"
    enable_ses                 = true
    deletion_protection        = false
    backup_retention_days      = 0
    alert_email                = "alerts@example.com"
    staging_zone_id            = "ZSTAGING"
    create_public_zone         = false
    attach_public_dns          = true
    enable_database            = true
    desired_count              = 1
    github_repository_id       = "100000000001"
    github_repository_owner_id = "100000000002"
  }

  assert {
    condition     = length(module.rds) == 1
    error_message = "an unset image still plans the database"
  }

  assert {
    condition     = module.ingress.ecs_service_desired_count == 0
    error_message = "an unset image plans no ECS service"
  }

  assert {
    condition     = length(aws_ecs_task_definition.db_ops) == 0
    error_message = "an unset image plans no ops task"
  }

  assert {
    condition     = length(aws_iam_role.db_ops_execution) == 0
    error_message = "an unset image plans no ops execution role"
  }
}

run "staging_without_github_ids_fails" {
  command = plan

  variables {
    aws_region            = "ap-southeast-2"
    aws_account_id        = "123456789012"
    environment           = "staging"
    enable_ses            = true
    deletion_protection   = false
    backup_retention_days = 0
    alert_email           = "alerts@example.com"
    staging_zone_id       = "ZSTAGING"
    create_public_zone    = false
    attach_public_dns     = true
  }

  expect_failures = [
    check.github_ids,
    terraform_data.github_ids,
  ]
}

run "staging_image_publish" {
  command = plan

  override_resource {
    target = module.ingress.aws_ecr_repository.service
    values = {
      arn = "arn:aws:ecr:ap-southeast-2:123456789012:repository/ch-staging/service"
    }
    override_during = plan
  }

  variables {
    aws_region                 = "ap-southeast-2"
    aws_account_id             = "123456789012"
    environment                = "staging"
    enable_ses                 = true
    deletion_protection        = false
    backup_retention_days      = 0
    alert_email                = "alerts@example.com"
    staging_zone_id            = "ZSTAGING"
    create_public_zone         = false
    attach_public_dns          = true
    github_repository_id       = "100000000001"
    github_repository_owner_id = "100000000002"
  }

  assert {
    condition = (
      length(aws_iam_openid_connect_provider.github) == 1 &&
      aws_iam_openid_connect_provider.github[0].url == "https://token.actions.githubusercontent.com" &&
      aws_iam_openid_connect_provider.github[0].client_id_list == toset(["sts.amazonaws.com"]) &&
      aws_iam_openid_connect_provider.github[0].thumbprint_list == null
    )
    error_message = "the provider url, audience, and unset thumbprint must match"
  }

  assert {
    condition     = length(aws_iam_role.image_publish) == 1 && length(aws_iam_role_policy.image_publish) == 1
    error_message = "staging plans one publish role and one role policy"
  }

  assert {
    condition = (
      length(jsondecode(aws_iam_role.image_publish[0].assume_role_policy).Statement) == 1 &&
      jsondecode(aws_iam_role.image_publish[0].assume_role_policy).Statement[0].Effect == "Allow" &&
      jsondecode(aws_iam_role.image_publish[0].assume_role_policy).Statement[0].Action == "sts:AssumeRoleWithWebIdentity" &&
      jsondecode(aws_iam_role.image_publish[0].assume_role_policy).Statement[0].Principal == { Federated = aws_iam_openid_connect_provider.github[0].arn } &&
      keys(jsondecode(aws_iam_role.image_publish[0].assume_role_policy).Statement[0].Condition) == ["StringEquals"] &&
      jsondecode(aws_iam_role.image_publish[0].assume_role_policy).Statement[0].Condition.StringEquals == {
        "token.actions.githubusercontent.com:aud"                 = "sts.amazonaws.com"
        "token.actions.githubusercontent.com:sub"                 = "repo:taftechnology@100000000002/community-hub-core@100000000001:ref:refs/heads/main"
        "token.actions.githubusercontent.com:job_workflow_ref"    = "taftechnology/community-hub-core/.github/workflows/ci.yml@refs/heads/main"
        "token.actions.githubusercontent.com:repository_id"       = "100000000001"
        "token.actions.githubusercontent.com:repository_owner_id" = "100000000002"
      }
    )
    error_message = "the trust must be one Allow statement with exactly the five StringEquals claims"
  }

  assert {
    condition = (
      length(jsondecode(aws_iam_role_policy.image_publish[0].policy).Statement) == 2 &&
      alltrue([
        for statement in jsondecode(aws_iam_role_policy.image_publish[0].policy).Statement :
        statement.Effect == "Allow"
      ])
    )
    error_message = "the role policy has exactly two Allow statements"
  }

  assert {
    condition = (
      length([
        for statement in jsondecode(aws_iam_role_policy.image_publish[0].policy).Statement : statement
        if statement.Action == "ecr:GetAuthorizationToken" && statement.Resource == "*"
      ]) == 1 &&
      length([
        for statement in jsondecode(aws_iam_role_policy.image_publish[0].policy).Statement : statement
        if(
          try(toset(statement.Action), toset([])) == toset([
            "ecr:BatchCheckLayerAvailability",
            "ecr:InitiateLayerUpload",
            "ecr:UploadLayerPart",
            "ecr:CompleteLayerUpload",
            "ecr:PutImage",
            "ecr:BatchGetImage",
            "ecr:DescribeImages",
            "ecr:DescribeImageScanFindings",
          ]) &&
          statement.Resource == module.ingress.repository_arn
        )
      ]) == 1
    )
    error_message = "GetAuthorizationToken is the only star action, and the other statement is the repository set"
  }

  assert {
    condition = (
      length(module.admin_static) == 1 &&
      length(aws_iam_role.admin_publish) == 1 &&
      length(aws_iam_role_policy.admin_publish) == 1 &&
      issensitive(output.admin_bucket) &&
      issensitive(output.admin_distribution_id)
    )
    error_message = "staging plans one admin shell, and the bucket and distribution outputs are sensitive"
  }

  assert {
    condition     = module.admin_static[0].content_security_policy == "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: https://files.communityhub-staging.net ${module.files.upload_origin}; font-src 'self'; connect-src 'self' https://au.api.communityhub-staging.net https://auth.au.communityhub-staging.net ${module.files.upload_origin}"
    error_message = "the admin loads images from itself, blob: previews, the public files origin and the private files bucket only"
  }

  assert {
    condition = (
      length(regexall("resource \"aws_iam_role_policy\" \"admin_publish\"", file("${path.module}/main.tf"))) == 1 &&
      length(regexall("role\\s*=\\s*aws_iam_role\\.admin_publish\\[count\\.index\\]\\.id", file("${path.module}/main.tf"))) == 1 &&
      length(regexall("policy\\s*=\\s*module\\.admin_static\\[count\\.index\\]\\.publish_policy", file("${path.module}/main.tf"))) == 1
    )
    error_message = "the admin publish role has exactly one policy, and it is the module publish policy"
  }

  assert {
    condition = (
      length(jsondecode(aws_iam_role.admin_publish[0].assume_role_policy).Statement) == 1 &&
      jsondecode(aws_iam_role.admin_publish[0].assume_role_policy).Statement[0].Effect == "Allow" &&
      jsondecode(aws_iam_role.admin_publish[0].assume_role_policy).Statement[0].Action == "sts:AssumeRoleWithWebIdentity" &&
      jsondecode(aws_iam_role.admin_publish[0].assume_role_policy).Statement[0].Principal == { Federated = aws_iam_openid_connect_provider.github[0].arn } &&
      keys(jsondecode(aws_iam_role.admin_publish[0].assume_role_policy).Statement[0].Condition) == ["StringEquals"] &&
      jsondecode(aws_iam_role.admin_publish[0].assume_role_policy).Statement[0].Condition.StringEquals == {
        "token.actions.githubusercontent.com:aud"                 = "sts.amazonaws.com"
        "token.actions.githubusercontent.com:sub"                 = "repo:taftechnology@100000000002/community-hub-core@100000000001:ref:refs/heads/main"
        "token.actions.githubusercontent.com:job_workflow_ref"    = "taftechnology/community-hub-core/.github/workflows/ci.yml@refs/heads/main"
        "token.actions.githubusercontent.com:repository_id"       = "100000000001"
        "token.actions.githubusercontent.com:repository_owner_id" = "100000000002"
      }
    )
    error_message = "the admin trust must be one Allow statement with exactly the five StringEquals claims"
  }
}
