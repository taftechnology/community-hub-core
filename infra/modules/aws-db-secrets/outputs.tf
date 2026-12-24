output "app_secret_arn" {
  description = "ARN of the app role password secret."
  value       = aws_secretsmanager_secret.app.arn
}

output "identity_secret_arn" {
  description = "ARN of the identity role password secret."
  value       = aws_secretsmanager_secret.identity.arn
}

output "platform_secret_arn" {
  description = "ARN of the platform role password secret."
  value       = aws_secretsmanager_secret.platform.arn
}

output "key_arn" {
  description = "ARN of the KMS key that encrypts the three role password secrets, the billing secret and the giving secret."
  value       = aws_kms_key.secrets.arn
}

output "billing_secret_arn" {
  description = "ARN of the billing secret."
  value       = aws_secretsmanager_secret.billing.arn
}

output "giving_secret_arn" {
  description = "ARN of the giving secret."
  value       = aws_secretsmanager_secret.giving.arn
}

output "rate_limit_secret_arn" {
  description = "ARN of the public rate-limit key secret."
  value       = aws_secretsmanager_secret.rate_limit.arn
  # No task may start before the key has its value.
  depends_on = [aws_secretsmanager_secret_version.rate_limit]
}

output "turnstile_secret_arn" {
  description = "ARN of the Turnstile secret."
  value       = aws_secretsmanager_secret.turnstile.arn
}

output "push_secret_arn" {
  description = "ARN of the push keys secret."
  value       = aws_secretsmanager_secret.push.arn
}
