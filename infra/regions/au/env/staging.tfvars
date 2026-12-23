aws_region                 = "ap-southeast-2"
aws_account_id             = "123456789012"
environment                = "staging"
deletion_protection        = false
backup_retention_days      = 0
create_public_zone         = false
attach_public_dns          = true
desired_count              = 0
enable_turnstile           = true
enable_database            = false
enable_budgets             = true
github_repository_id       = "1374054927"
github_repository_owner_id = "41717792"
support_requests_enabled   = true
form_mail_enabled          = true
form_uploads_enabled       = true
# Cloudflare's published "always passes" test site key, not a secret.
turnstile_site_key = "1x00000000000000000000AA"
