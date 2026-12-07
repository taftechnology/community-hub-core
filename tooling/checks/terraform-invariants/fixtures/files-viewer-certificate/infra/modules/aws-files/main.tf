resource "aws_acm_certificate" "files" {
  region = "us-east-1"
}

resource "aws_acm_certificate_validation" "files" {
  region = "us-east-1"
}

resource "aws_s3_bucket" "files" {
  region = var.aws_region
}

resource "aws_cloudfront_distribution" "files" {
  enabled = true
}
