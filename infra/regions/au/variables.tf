variable "aws_region" {
  type        = string
  description = "AWS region for the cell. Must stay in Australia."

  validation {
    condition     = var.aws_region == "ap-southeast-2"
    error_message = "AU cell must stay in ap-southeast-2."
  }
}

variable "aws_account_id" {
  type        = string
  description = "AWS account ID for plan-known IAM ARNs."
}

variable "environment" {
  type        = string
  description = "staging or prod."

  validation {
    condition     = contains(["staging", "prod"], var.environment)
    error_message = "environment must be staging or prod."
  }
}

variable "deletion_protection" {
  type        = bool
  description = "Must be true in prod. The RDS instance uses this variable; the prod check rejects a prod plan that turns it off."
  default     = false
}

variable "backup_retention_days" {
  type        = number
  description = "Must be >= 7 in prod."
  default     = 0
}

variable "enable_kms_endpoint" {
  type        = bool
  description = "Create the KMS interface endpoint. Staging defaults off."
  default     = false
}

variable "alert_email" {
  type        = string
  description = "Email for budget and RDS alarm SNS subscriptions."
}

variable "staging_zone_id" {
  type        = string
  description = "Hosted zone id for communityhub-staging.net. Required in staging. Passed at plan time, not committed in tfvars."
  default     = null
}

variable "create_public_zone" {
  type        = bool
  description = "False in staging. True in production."
}

variable "attach_public_dns" {
  type        = bool
  description = "True in staging. False in production."
}

variable "desired_count" {
  type        = number
  description = "ECS desired count. Stays 0 until a person raises it."
  default     = 0
}

variable "enable_turnstile" {
  type        = bool
  default     = false
  description = "Passes the Turnstile secret to the service task (TURNSTILE_SECRET). Put the secret's value in first: an empty secret stops the task from starting."
}

variable "enable_push" {
  type        = bool
  default     = false
  description = "Passes the push keys to the service task (PUSH_KEYS). The secret must hold a value before this is applied: a task can't start with an empty secret."
}

variable "turnstile_site_key" {
  type        = string
  description = "Cloudflare Turnstile's site key (public, not a secret) for the app's check page. Null until the widget solves in the app's web views; then the page and the app's guest RSVP are on."
  default     = null
}

variable "app_passkey" {
  type = object({
    ios_app_id          = string
    android_package     = string
    android_cert_sha256 = list(string)
  })
  description = "The app's public identifiers for passkeys on the zone's apex (public, not secrets). Null until the project owner collects them: the two well-known files and the app's passkey calls are then off."
  default     = null
}

variable "service_image" {
  type        = string
  description = "Service image digest. Null plans no task definition and no ECS service."
  default     = null
}

variable "enable_budgets" {
  type        = bool
  description = "Create the per-environment budget. Off until the cost-allocation tag is active."
  default     = false
}

variable "enable_database" {
  type        = bool
  description = "Plan the RDS module. False parks staging by removing it. Production refuses false."
  default     = true
}

variable "github_repository_id" {
  type        = string
  description = "GitHub repository id for the staging image-publish trust. Null outside staging."
  default     = null
}

variable "github_repository_owner_id" {
  type        = string
  description = "GitHub repository owner id for the staging image-publish trust. Null outside staging."
  default     = null
}

variable "support_requests_enabled" {
  type        = bool
  default     = false
  description = "Turns Help & Support on for the service task (SUPPORT_REQUESTS_ENABLED). Set in staging.tfvars only; production stays off until the proof."
}

variable "form_mail_enabled" {
  type        = bool
  default     = false
  description = "Turns the emails a form sends on for the service task (FORM_MAIL_ENABLED). Set in staging.tfvars only; production stays off until the proof."
}

variable "record_reminders_enabled" {
  type        = bool
  default     = false
  description = "Turns the email to staff before a record is due on for the service task (RECORD_REMINDERS_ENABLED). Set in staging.tfvars only; production stays off until the proof."
}

variable "retention_job_enabled" {
  type        = bool
  default     = true
  description = "Runs the hourly timer that deletes what is past its retention time (RETENTION_JOB_ENABLED, ADR 0054). On in staging and production; false stops it."
}

variable "volunteer_reminders_enabled" {
  type        = bool
  default     = false
  description = "Turns the email to staff about volunteer checks on for the service task (VOLUNTEER_REMINDERS_ENABLED). Set in staging.tfvars only; production stays off until the proof."
}

variable "membership_emails_enabled" {
  type        = bool
  default     = false
  description = "Turns the welcome, renewal and expired emails to members on for the service task (MEMBERSHIP_EMAILS_ENABLED). Set in staging.tfvars only; production stays off until the proof."
}

variable "membership_payments_enabled" {
  type        = bool
  default     = false
  description = "Turns paying for a membership online on for the service task (MEMBERSHIP_PAYMENTS_ENABLED). Set in neither staging.tfvars nor prod.tfvars: GivingJar must be deployed with membership payments first."
}

variable "shop_emails_enabled" {
  type        = bool
  default     = false
  description = "Turns the parish shop's receipts, status emails and staff alerts on for the service task (SHOP_EMAILS_ENABLED). Set in staging.tfvars only; production stays off until the proof."
}

variable "shop_payments_enabled" {
  type        = bool
  default     = false
  description = "Turns paying online in the parish shop on for the service task (SHOP_PAYMENTS_ENABLED). Set in neither staging.tfvars nor prod.tfvars: GivingJar must be deployed with shop payments first."
}

variable "form_uploads_enabled" {
  type        = bool
  default     = false
  description = "Turns file uploads on forms on for the service task (FORM_UPLOADS_ENABLED). Set in staging.tfvars only; production stays off until the proof."
}

variable "enable_ses" {
  type        = bool
  default     = false
  description = "Creates the SES identity, configuration set, mail DNS records, send policy and reputation alarms."
}

variable "broadcast_mail_enabled" {
  type        = bool
  default     = false
  description = "Turns broadcast sending on for the service task (BROADCAST_MAIL_ENABLED). Off in production until docs/runbooks/production-email.md is done."
}

variable "bulk_mail_per_second" {
  type        = number
  default     = 1
  description = "Broadcast emails each task sends a second (BULK_MAIL_PER_SECOND)."
}
