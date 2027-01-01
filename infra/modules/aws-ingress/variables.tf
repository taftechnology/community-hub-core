variable "aws_region" {
  type = string

  validation {
    condition     = var.aws_region == "ap-southeast-2"
    error_message = "ingress stays in ap-southeast-2."
  }
}

variable "aws_account_id" {
  type = string
}

variable "name" {
  type = string
}

variable "environment" {
  type = string

  validation {
    condition     = contains(["staging", "prod"], var.environment)
    error_message = "environment must be staging or prod."
  }
}

variable "project" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "private_subnet_ids" {
  type = list(string)

  validation {
    condition     = length(var.private_subnet_ids) == 2
    error_message = "the VPC link is created with both private subnets."
  }
}

variable "task_security_group_id" {
  type = string
}

variable "cloud_map_record_type" {
  type    = string
  default = "SRV"

  validation {
    condition     = var.cloud_map_record_type == "SRV"
    error_message = "Cloud Map record type must be SRV."
  }
}

variable "zone_name" {
  type = string
}

variable "create_public_zone" {
  type    = bool
  default = false

  validation {
    condition     = !(var.create_public_zone && var.public_zone_id != null)
    error_message = "Do not pass a zone id when create_public_zone is true."
  }
}

variable "attach_public_dns" {
  type    = bool
  default = false

  validation {
    condition     = !var.attach_public_dns || var.public_zone_id != null || var.create_public_zone
    error_message = "attach_public_dns requires a zone id or create_public_zone."
  }
}

variable "public_zone_id" {
  type    = string
  default = null
}

variable "minimum_tls_version" {
  type    = string
  default = "TLS_1_2"

  validation {
    condition     = var.minimum_tls_version == "TLS_1_2"
    error_message = "minimum TLS version is 1.2."
  }
}

variable "stage_name" {
  type    = string
  default = "$default"

  validation {
    condition     = var.stage_name == "$default" || var.overwrite_request_path
    error_message = "a named stage must overwrite the request path."
  }
}

variable "overwrite_request_path" {
  type    = bool
  default = false
}

variable "disable_execute_api_endpoint" {
  type    = bool
  default = true

  validation {
    condition     = var.disable_execute_api_endpoint
    error_message = "execute-api stays disabled."
  }
}

variable "access_log_retention_days" {
  type    = number
  default = 14

  validation {
    condition     = var.access_log_retention_days > 0
    error_message = "access log retention must be greater than zero."
  }
}

variable "desired_count" {
  type    = number
  default = 0
}

variable "cpu_architecture" {
  type    = string
  default = "ARM64"

  validation {
    condition     = var.cpu_architecture == "ARM64"
    error_message = "cpu architecture must be ARM64."
  }
}

variable "capacity_provider" {
  type    = string
  default = "FARGATE"

  validation {
    condition     = contains(["FARGATE", "FARGATE_SPOT"], var.capacity_provider) && !(var.environment == "prod" && var.capacity_provider == "FARGATE_SPOT")
    error_message = "capacity provider is FARGATE or FARGATE_SPOT, and prod cannot use FARGATE_SPOT."
  }
}

variable "task_subnet_ids" {
  type    = list(string)
  default = []

  validation {
    condition     = var.service_image == null || length(var.task_subnet_ids) > 0
    error_message = "a set image needs at least one task subnet."
  }
}

variable "execution_role_arn" {
  type    = string
  default = ""

  validation {
    condition     = var.service_image == null || var.execution_role_arn != ""
    error_message = "a set image needs execution_role_arn."
  }
}

variable "execution_role_name" {
  type    = string
  default = ""

  validation {
    condition     = var.service_image == null || var.execution_role_name != ""
    error_message = "a set image needs execution_role_name."
  }
}

variable "task_role_arn" {
  type    = string
  default = ""

  validation {
    condition     = var.service_image == null || var.task_role_arn != ""
    error_message = "a set image needs task_role_arn."
  }
}

variable "log_group_name" {
  type    = string
  default = ""

  validation {
    condition     = var.service_image == null || var.log_group_name != ""
    error_message = "a set image needs log_group_name."
  }
}

variable "db_host" {
  type    = string
  default = ""

  validation {
    condition     = var.service_image == null || var.db_host != ""
    error_message = "a set image needs db_host."
  }
}

variable "db_port" {
  type    = number
  default = 5432
}

variable "envelope_key_arn" {
  type    = string
  default = ""

  validation {
    condition     = var.service_image == null || var.envelope_key_arn != ""
    error_message = "a set image needs envelope_key_arn."
  }
}

variable "app_secret_arn" {
  type    = string
  default = ""

  validation {
    condition     = var.service_image == null || var.app_secret_arn != ""
    error_message = "a set image needs app_secret_arn."
  }
}

variable "identity_secret_arn" {
  type    = string
  default = ""

  validation {
    condition     = var.service_image == null || var.identity_secret_arn != ""
    error_message = "a set image needs identity_secret_arn."
  }
}

variable "platform_secret_arn" {
  type    = string
  default = ""

  validation {
    condition     = var.service_image == null || var.platform_secret_arn != ""
    error_message = "a set image needs platform_secret_arn."
  }
}

variable "rate_limit_secret_arn" {
  type        = string
  default     = null
  description = "Secret holding PUBLIC_RATE_LIMIT_KEY, the key the public and app routes hash their rate-limit counters with."
}

variable "turnstile_secret_arn" {
  type    = string
  default = null
}

variable "push_secret_arn" {
  type        = string
  default     = null
  description = "Secret holding PUSH_KEYS, Apple's and Google's push signing keys as JSON. It must hold a value before a task takes it. Null leaves push off."
}

variable "billing_secret_arn" {
  type    = string
  default = null
}

variable "giving_secret_arn" {
  type    = string
  default = null
}

variable "service_image" {
  type    = string
  default = null

  validation {
    condition = (
      var.service_image == null ||
      can(regex("^${var.aws_account_id}\\.dkr\\.ecr\\.ap-southeast-2\\.amazonaws\\.com/${var.name}/service@sha256:[0-9a-f]{64}$", var.service_image))
    )
    error_message = "service_image must be a lowercase sha256 digest in this account's ap-southeast-2 ECR repository."
  }
}

variable "mail_from_address" {
  type        = string
  default     = null
  description = "Optional sender email address for Amazon SES sign-in codes."

  validation {
    condition     = var.mail_from_address == null || can(regex("^[^\\s<>@]+@[^\\s<>@]+$", var.mail_from_address))
    error_message = "mail_from_address must be a single local@domain with no whitespace or angle brackets."
  }

  validation {
    condition     = (var.mail_from_address == null) == (var.ses_configuration_set == null)
    error_message = "mail_from_address and ses_configuration_set must both be set or both be null."
  }
}

variable "ses_configuration_set" {
  type        = string
  default     = null
  description = "Optional Amazon SES configuration set name for sign-in emails."

  validation {
    condition     = var.ses_configuration_set == null || can(regex("^[A-Za-z0-9_-]{1,64}$", var.ses_configuration_set))
    error_message = "ses_configuration_set must match ^[A-Za-z0-9_-]{1,64}$."
  }
}

variable "files" {
  type = object({
    bucket          = string
    public_bucket   = string
    public_base_url = string
    distribution_id = string
  })
  default     = null
  description = "Optional file storage settings for the service: the private bucket, the public bucket, the public base URL and the CDN distribution id. When null, the four FILES_* environment entries are left out."
}

variable "proof_inbox_domain" {
  type        = string
  default     = null
  description = "Staging only: the proof harness inbox domain (inbox.<zone>). Sets PROOF_INBOX_DOMAIN on the task so provision-owner may issue a proof set-up code. Must be null in prod."

  validation {
    condition     = var.proof_inbox_domain == null || (var.environment == "staging" && can(regex("^inbox\\.[a-z0-9-]+(\\.[a-z0-9-]+)+$", var.proof_inbox_domain)))
    error_message = "proof_inbox_domain is null, or inbox.<lower-case zone> on staging only."
  }
}

variable "turnstile_site_key" {
  type        = string
  default     = null
  description = "Cloudflare Turnstile's site key, for the check page the app opens. A public value, not a secret: it is passed as a plain environment variable (TURNSTILE_SITE_KEY), never as a secret ARN. Null leaves the variable out, and the check page and the app's guest RSVP answer 503."

  validation {
    condition     = var.turnstile_site_key == null || can(regex("^[A-Za-z0-9_-]{1,64}$", var.turnstile_site_key))
    error_message = "turnstile_site_key is null, or 1 to 64 letters, digits, underscores and hyphens."
  }
}

variable "support_requests_enabled" {
  type        = bool
  default     = false
  description = "Sets SUPPORT_REQUESTS_ENABLED on the task: true turns Help & Support (and the ops console support area) on. Staging only until the proof; production stays false."
}

variable "form_mail_enabled" {
  type        = bool
  default     = false
  description = "Sets FORM_MAIL_ENABLED on the task: true turns the emails a form sends on. Staging only until the proof; production stays false."
}

variable "record_reminders_enabled" {
  type        = bool
  default     = false
  description = "Sets RECORD_REMINDERS_ENABLED on the task: true turns the email before a record is due on. Staging only until the proof; production stays false."
}

variable "retention_job_enabled" {
  type        = bool
  default     = true
  description = "Sets RETENTION_JOB_ENABLED on the task: the hourly timer that deletes what is past its retention time (ADR 0054). On everywhere; false stops it."
}

variable "volunteer_reminders_enabled" {
  type        = bool
  default     = false
  description = "Sets VOLUNTEER_REMINDERS_ENABLED on the task: true turns the email to staff about volunteer checks on. Staging only until the proof; production stays false."
}

variable "membership_emails_enabled" {
  type        = bool
  default     = false
  description = "Sets MEMBERSHIP_EMAILS_ENABLED on the task: true turns the emails to members on. Staging only until the proof; production stays false."
}

variable "membership_payments_enabled" {
  type        = bool
  default     = false
  description = "Sets MEMBERSHIP_PAYMENTS_ENABLED on the task: true lets a join be paid online. Off in every environment: GivingJar must be deployed with membership payments first."
}

variable "shop_emails_enabled" {
  type        = bool
  default     = false
  description = "Sets SHOP_EMAILS_ENABLED on the task: true turns the parish shop's emails on. Staging only until the proof; production stays false."
}

variable "shop_payments_enabled" {
  type        = bool
  default     = false
  description = "Sets SHOP_PAYMENTS_ENABLED on the task: true lets the parish shop take orders. Off in every environment: GivingJar must be deployed with shop payments first."
}

variable "form_uploads_enabled" {
  type        = bool
  default     = false
  description = "Sets FORM_UPLOADS_ENABLED on the task: true turns file fields and file uploads on forms on. Staging only until the proof; production stays false."
}

variable "app_passkey" {
  type = object({
    ios_app_id          = string
    android_package     = string
    android_cert_sha256 = list(string)
  })
  default     = null
  description = "The app's public identifiers for passkeys on the zone's apex (ADR 0045): the iOS app id (team id and bundle id), the Android package, and one to five signing certificate fingerprints. Public values, passed as plain environment variables. Null leaves all three out, and the two well-known files and the app's passkey calls answer 404."

  validation {
    condition = var.app_passkey == null ? true : (
      can(regex("^[A-Z0-9]{10}\\.[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)*$", var.app_passkey.ios_app_id)) &&
      can(regex("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+$", var.app_passkey.android_package)) &&
      length(var.app_passkey.android_cert_sha256) >= 1 &&
      length(var.app_passkey.android_cert_sha256) <= 5 &&
      length(distinct(var.app_passkey.android_cert_sha256)) == length(var.app_passkey.android_cert_sha256) &&
      alltrue([for c in var.app_passkey.android_cert_sha256 : can(regex("^([0-9A-F]{2}:){31}[0-9A-F]{2}$", c))])
    )
    error_message = "app_passkey is null, or an iOS app id (team id, dot, bundle id), an Android package, and one to five different upper-case colon-separated SHA-256 fingerprints."
  }
}

variable "broadcast_mail_enabled" {
  type        = bool
  default     = false
  description = "Sets BROADCAST_MAIL_ENABLED on the task."

  validation {
    condition     = !var.broadcast_mail_enabled || var.mail_from_address != null
    error_message = "broadcast mail needs mail_from_address."
  }
}

variable "bulk_mail_per_second" {
  type        = number
  default     = 1
  description = "Sets BULK_MAIL_PER_SECOND on the task."

  validation {
    condition     = var.bulk_mail_per_second >= 1 && var.bulk_mail_per_second <= 50 && floor(var.bulk_mail_per_second) == var.bulk_mail_per_second
    error_message = "bulk_mail_per_second is a whole number from 1 to 50."
  }
}
