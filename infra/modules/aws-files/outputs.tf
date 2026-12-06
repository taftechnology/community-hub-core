output "bucket_name" {
  description = "Private files bucket name."
  value       = aws_s3_bucket.files.bucket
}

output "public_bucket_name" {
  description = "Public files bucket name. It holds copies of published public files only."
  value       = aws_s3_bucket.public.bucket
}

output "public_base_url" {
  description = "Base URL that serves the public copies."
  value       = "https://${local.hostname}"
}

output "distribution_id" {
  description = "Files CloudFront distribution id."
  value       = aws_cloudfront_distribution.files.id
}

output "distribution_arn" {
  description = "Files CloudFront distribution ARN."
  value       = aws_cloudfront_distribution.files.arn
}

output "upload_origin" {
  description = "The private bucket's Sydney host. The admin site's connect-src allows exactly this."
  value       = "https://${aws_s3_bucket.files.bucket}.s3.${var.aws_region}.amazonaws.com"
}

output "task_policy" {
  description = "IAM policy for the service task role."
  value       = local.task_policy
}
