output "rds_hostname" {
  description = "RDS hostname. Null when enable_database is false."
  value       = var.enable_database ? module.rds[0].address : null
}

output "envelope_key_arn" {
  description = "ARN of the envelope KMS wrapping key."
  value       = module.envelope.key_arn
}

output "kms_endpoint_id" {
  description = "ID of the KMS interface VPC endpoint. Null when the endpoint is off."
  value       = module.envelope.endpoint_id
}

output "envelope_key_policy" {
  description = "Envelope KMS key policy document."
  value       = module.envelope.key_policy
}

output "storage_key_policy" {
  description = "Storage KMS key policy document."
  value       = module.kms.key_policy
}

output "execution_policy" {
  description = "Service execution role policy document."
  value       = module.envelope.execution_policy
}

output "admin_bucket" {
  description = "Admin static bucket name. Sensitive so apply does not print it."
  value       = one(module.admin_static[*].bucket_name)
  sensitive   = true
}

output "admin_distribution_id" {
  description = "Admin CloudFront distribution id. Sensitive so apply does not print it."
  value       = one(module.admin_static[*].distribution_id)
  sensitive   = true
}

output "proof_inbox_bucket" {
  description = "Staging proof inbox bucket name (generated). Sensitive so apply does not print it; read it with terraform output -raw."
  value       = one(aws_s3_bucket.proof_inbox[*].id)
  sensitive   = true
}
