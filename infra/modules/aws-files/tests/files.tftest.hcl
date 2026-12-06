mock_provider "aws" {
  override_during = plan

  mock_resource "aws_cloudfront_origin_access_control" {
    defaults = {
      id = "E123MOCKOAC"
    }
  }

  mock_resource "aws_cloudfront_response_headers_policy" {
    defaults = {
      id = "E123MOCKHEADERS"
    }
  }

  mock_resource "aws_cloudfront_distribution" {
    defaults = {
      id             = "E123MOCKDIST"
      arn            = "arn:aws:cloudfront::123456789012:distribution/MOCKDIST"
      domain_name    = "d111111abcdef8.cloudfront.net"
      hosted_zone_id = "Z2FDTNDATAQYW2"
    }
  }

  mock_resource "aws_acm_certificate" {
    defaults = {
      arn = "arn:aws:acm:us-east-1:123456789012:certificate/mock-files"
      domain_validation_options = [
        {
          domain_name           = "files.example.net"
          resource_record_name  = "_mock.files.example.net."
          resource_record_type  = "CNAME"
          resource_record_value = "_mock.acm-validations.aws."
        },
      ]
    }
  }

  mock_resource "aws_kms_key" {
    defaults = {
      arn = "arn:aws:kms:ap-southeast-2:123456789012:key/mock-files-key"
    }
  }
}

override_resource {
  override_during = plan
  target          = aws_s3_bucket.files
  values = {
    bucket                      = "ch-staging-files-20260101000000000000000001"
    arn                         = "arn:aws:s3:::ch-staging-files-20260101000000000000000001"
    bucket_regional_domain_name = "ch-staging-files-20260101000000000000000001.s3.ap-southeast-2.amazonaws.com"
  }
}

override_resource {
  override_during = plan
  target          = aws_s3_bucket.public
  values = {
    bucket                      = "ch-staging-public-files-20260101000000000000000002"
    arn                         = "arn:aws:s3:::ch-staging-public-files-20260101000000000000000002"
    bucket_regional_domain_name = "ch-staging-public-files-20260101000000000000000002.s3.ap-southeast-2.amazonaws.com"
  }
}

run "happy" {
  command = plan

  variables {
    name         = "ch-staging"
    environment  = "staging"
    project      = "community-hub"
    aws_region   = "ap-southeast-2"
    zone_name    = "example.net"
    zone_id      = "ZMOCKZONE"
    admin_origin = "https://admin.example.net"
  }

  # Setting 1: both buckets block public access, the public bucket is read only through this distribution.
  assert {
    condition = (
      aws_s3_bucket.files.bucket_prefix == "ch-staging-files-" &&
      aws_s3_bucket.public.bucket_prefix == "ch-staging-public-files-" &&
      length(aws_s3_bucket.files.bucket_prefix) <= 37 &&
      length(aws_s3_bucket.public.bucket_prefix) <= 37 &&
      aws_s3_bucket.files.force_destroy == false &&
      aws_s3_bucket.public.force_destroy == false &&
      aws_s3_bucket.files.region == "ap-southeast-2" &&
      aws_s3_bucket.public.region == "ap-southeast-2" &&
      aws_s3_bucket_public_access_block.files.region == "ap-southeast-2" &&
      aws_s3_bucket_public_access_block.public.region == "ap-southeast-2" &&
      aws_s3_bucket_ownership_controls.files.region == "ap-southeast-2" &&
      aws_s3_bucket_ownership_controls.public.region == "ap-southeast-2" &&
      aws_kms_key.files.region == "ap-southeast-2"
    )
    error_message = "both buckets, their controls and the key are in ap-southeast-2"
  }

  assert {
    condition = (
      aws_s3_bucket_public_access_block.files.block_public_acls &&
      aws_s3_bucket_public_access_block.files.block_public_policy &&
      aws_s3_bucket_public_access_block.files.ignore_public_acls &&
      aws_s3_bucket_public_access_block.files.restrict_public_buckets &&
      aws_s3_bucket_public_access_block.public.block_public_acls &&
      aws_s3_bucket_public_access_block.public.block_public_policy &&
      aws_s3_bucket_public_access_block.public.ignore_public_acls &&
      aws_s3_bucket_public_access_block.public.restrict_public_buckets &&
      one(aws_s3_bucket_ownership_controls.files.rule).object_ownership == "BucketOwnerEnforced" &&
      one(aws_s3_bucket_ownership_controls.public.rule).object_ownership == "BucketOwnerEnforced"
    )
    error_message = "both buckets block all public access and enforce bucket-owner ownership"
  }

  assert {
    condition = (
      length([for s in jsondecode(aws_s3_bucket_policy.public.policy).Statement : s if s.Effect == "Allow"]) == 1 &&
      one([for s in jsondecode(aws_s3_bucket_policy.public.policy).Statement : s if s.Effect == "Allow"]).Principal == { Service = "cloudfront.amazonaws.com" } &&
      one([for s in jsondecode(aws_s3_bucket_policy.public.policy).Statement : s if s.Effect == "Allow"]).Action == "s3:GetObject" &&
      one([for s in jsondecode(aws_s3_bucket_policy.public.policy).Statement : s if s.Effect == "Allow"]).Resource == "arn:aws:s3:::ch-staging-public-files-20260101000000000000000002/p/*" &&
      one([for s in jsondecode(aws_s3_bucket_policy.public.policy).Statement : s if s.Effect == "Allow"]).Condition == { StringEquals = { "AWS:SourceArn" = "arn:aws:cloudfront::123456789012:distribution/MOCKDIST" } } &&
      length([for s in jsondecode(aws_s3_bucket_policy.files.policy).Statement : s if s.Effect == "Allow"]) == 0
    )
    error_message = "the public bucket allows GetObject on p/* only to this distribution, and the private bucket allows nothing"
  }

  # Setting 2: own rotating key with a Bucket Key.
  assert {
    condition = (
      one(aws_s3_bucket_server_side_encryption_configuration.files.rule).apply_server_side_encryption_by_default[0].sse_algorithm == "aws:kms" &&
      one(aws_s3_bucket_server_side_encryption_configuration.files.rule).apply_server_side_encryption_by_default[0].kms_master_key_id == aws_kms_key.files.arn &&
      one(aws_s3_bucket_server_side_encryption_configuration.files.rule).bucket_key_enabled &&
      aws_kms_key.files.enable_key_rotation &&
      aws_kms_key.files.deletion_window_in_days == 30 &&
      one(aws_s3_bucket_server_side_encryption_configuration.public.rule).apply_server_side_encryption_by_default[0].sse_algorithm == "AES256"
    )
    error_message = "the private bucket uses its own rotating KMS key with a Bucket Key, the public bucket uses SSE-S3"
  }

  # Setting 3: TLS only.
  assert {
    condition = (
      length([for s in jsondecode(aws_s3_bucket_policy.files.policy).Statement : s if s.Effect == "Deny"]) == 1 &&
      one([for s in jsondecode(aws_s3_bucket_policy.files.policy).Statement : s if s.Effect == "Deny"]).Action == "s3:*" &&
      one([for s in jsondecode(aws_s3_bucket_policy.files.policy).Statement : s if s.Effect == "Deny"]).Principal == "*" &&
      one([for s in jsondecode(aws_s3_bucket_policy.files.policy).Statement : s if s.Effect == "Deny"]).Condition == { Bool = { "aws:SecureTransport" = "false" } } &&
      length([for s in jsondecode(aws_s3_bucket_policy.public.policy).Statement : s if s.Effect == "Deny"]) == 1 &&
      one([for s in jsondecode(aws_s3_bucket_policy.public.policy).Statement : s if s.Effect == "Deny"]).Action == "s3:*" &&
      one([for s in jsondecode(aws_s3_bucket_policy.public.policy).Statement : s if s.Effect == "Deny"]).Principal == "*" &&
      one([for s in jsondecode(aws_s3_bucket_policy.public.policy).Statement : s if s.Effect == "Deny"]).Condition == { Bool = { "aws:SecureTransport" = "false" } }
    )
    error_message = "each bucket policy denies s3:* when aws:SecureTransport is false"
  }

  # Setting 4: CORS.
  assert {
    condition = (
      length(aws_s3_bucket_cors_configuration.files.cors_rule) == 1 &&
      one(aws_s3_bucket_cors_configuration.files.cors_rule).allowed_methods == toset(["POST"]) &&
      one(aws_s3_bucket_cors_configuration.files.cors_rule).allowed_origins == toset(["https://admin.example.net"])
    )
    error_message = "CORS allows POST from the admin origin only"
  }

  # Setting 5: versioning and lifecycle.
  assert {
    condition = (
      one(aws_s3_bucket_versioning.files.versioning_configuration).status == "Enabled" &&
      one([for r in aws_s3_bucket_lifecycle_configuration.files.rule : r if one(r.filter).prefix == "uploads/"]).status == "Enabled" &&
      one(one([for r in aws_s3_bucket_lifecycle_configuration.files.rule : r if one(r.filter).prefix == "uploads/"]).expiration).days == 1 &&
      one(one([for r in aws_s3_bucket_lifecycle_configuration.files.rule : r if one(r.filter).prefix == "uploads/"]).abort_incomplete_multipart_upload).days_after_initiation == 1 &&
      one(one([for r in aws_s3_bucket_lifecycle_configuration.files.rule : r if one(r.filter).prefix == "files/"]).noncurrent_version_expiration).noncurrent_days == 30
    )
    error_message = "versioning is on, uploads/ expires after 1 day, old versions under files/ expire after 30 days"
  }

  # Setting 10: task role scope.
  assert {
    condition = (
      length(jsondecode(output.task_policy).Statement) == 4 &&
      toset(flatten([
        for s in jsondecode(output.task_policy).Statement :
        try(tolist(s.Resource), [s.Resource])
        ])) == toset([
        "arn:aws:s3:::ch-staging-files-20260101000000000000000001/files/*",
        "arn:aws:s3:::ch-staging-files-20260101000000000000000001/uploads/*",
        "arn:aws:s3:::ch-staging-public-files-20260101000000000000000002/p/*",
        "arn:aws:kms:ap-southeast-2:123456789012:key/mock-files-key",
        "arn:aws:cloudfront::123456789012:distribution/MOCKDIST",
      ]) &&
      toset(flatten([
        for s in jsondecode(output.task_policy).Statement :
        try(tolist(s.Action), [s.Action])
      ])) == toset(["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "kms:GenerateDataKey", "kms:Decrypt", "cloudfront:CreateInvalidation"]) &&
      length([for s in jsondecode(output.task_policy).Statement : s if s.Effect != "Allow"]) == 0 &&
      !strcontains(output.task_policy, "s3:*") &&
      !strcontains(output.task_policy, "\"*\"")
    )
    error_message = "the task policy reaches only the five named resources, allows only the named actions, and has no Deny or wildcard"
  }

  assert {
    condition = (
      one([
        for s in jsondecode(output.task_policy).Statement : s
        if try(toset(s.Action), toset([s.Action])) == toset(["kms:GenerateDataKey", "kms:Decrypt"])
      ]).Resource == "arn:aws:kms:ap-southeast-2:123456789012:key/mock-files-key" &&
      one([
        for s in jsondecode(output.task_policy).Statement : s
        if try(toset(s.Action), toset([s.Action])) == toset(["cloudfront:CreateInvalidation"])
      ]).Resource == "arn:aws:cloudfront::123456789012:distribution/MOCKDIST" &&
      toset(one([
        for s in jsondecode(output.task_policy).Statement : s
        if try(toset(s.Action), toset([s.Action])) == toset(["s3:GetObject", "s3:PutObject", "s3:DeleteObject"])
      ]).Resource) == toset(["arn:aws:s3:::ch-staging-files-20260101000000000000000001/files/*", "arn:aws:s3:::ch-staging-files-20260101000000000000000001/uploads/*"]) &&
      one([
        for s in jsondecode(output.task_policy).Statement : s
        if try(toset(s.Action), toset([s.Action])) == toset(["s3:PutObject", "s3:DeleteObject"])
      ]).Resource == "arn:aws:s3:::ch-staging-public-files-20260101000000000000000002/p/*"
    )
    error_message = "each task policy statement carries its own actions and resources"
  }

  # CDN: certificate, TLS, methods, cache, headers.
  assert {
    condition = (
      aws_acm_certificate.files.region == "us-east-1" &&
      aws_acm_certificate.files.domain_name == "files.example.net" &&
      aws_acm_certificate_validation.files.region == "us-east-1" &&
      aws_cloudfront_distribution.files.aliases == toset(["files.example.net"]) &&
      one(aws_cloudfront_distribution.files.viewer_certificate).minimum_protocol_version == "TLSv1.2_2021" &&
      one(aws_cloudfront_distribution.files.viewer_certificate).ssl_support_method == "sni-only" &&
      one(aws_cloudfront_distribution.files.default_cache_behavior).viewer_protocol_policy == "redirect-to-https" &&
      one(aws_cloudfront_distribution.files.default_cache_behavior).allowed_methods == toset(["GET", "HEAD"]) &&
      one(aws_cloudfront_distribution.files.default_cache_behavior).default_ttl == 3600 &&
      one(aws_cloudfront_distribution.files.default_cache_behavior).max_ttl == 3600 &&
      one(aws_cloudfront_distribution.files.origin).domain_name == "ch-staging-public-files-20260101000000000000000002.s3.ap-southeast-2.amazonaws.com" &&
      one(aws_cloudfront_distribution.files.origin).origin_access_control_id == "E123MOCKOAC" &&
      length(aws_cloudfront_distribution.files.ordered_cache_behavior) == 0
    )
    error_message = "the files CDN uses a us-east-1 certificate, TLS 1.2, GET and HEAD only, and a one-hour cache"
  }

  assert {
    condition = (
      one(aws_cloudfront_response_headers_policy.files.security_headers_config).content_type_options[0].override &&
      one(aws_cloudfront_response_headers_policy.files.security_headers_config).referrer_policy[0].referrer_policy == "no-referrer" &&
      one(aws_cloudfront_response_headers_policy.files.security_headers_config).strict_transport_security[0].access_control_max_age_sec == 31536000 &&
      aws_route53_record.files.type == "A" &&
      aws_route53_record.files.name == "files.example.net" &&
      aws_route53_record.files.alias[0].name == "d111111abcdef8.cloudfront.net"
    )
    error_message = "the response headers carry nosniff, no-referrer and HSTS, and DNS is one A alias"
  }

  assert {
    condition = (
      output.upload_origin == "https://ch-staging-files-20260101000000000000000001.s3.ap-southeast-2.amazonaws.com" &&
      output.public_base_url == "https://files.example.net" &&
      output.bucket_name == aws_s3_bucket.files.bucket &&
      output.public_bucket_name == aws_s3_bucket.public.bucket &&
      output.bucket_name != "ch-staging-files" &&
      output.public_bucket_name != "ch-staging-public-files"
    )
    error_message = "outputs name the private bucket's Sydney host and the public base URL"
  }
}

run "region_must_be_sydney" {
  command = plan

  variables {
    name         = "ch-staging"
    environment  = "staging"
    project      = "community-hub"
    aws_region   = "us-east-1"
    zone_name    = "example.net"
    zone_id      = "ZMOCKZONE"
    admin_origin = "https://admin.example.net"
  }

  expect_failures = [var.aws_region]
}

run "admin_origin_must_be_https" {
  command = plan

  variables {
    name         = "ch-staging"
    environment  = "staging"
    project      = "community-hub"
    aws_region   = "ap-southeast-2"
    zone_name    = "example.net"
    zone_id      = "ZMOCKZONE"
    admin_origin = "http://admin.example.net"
  }

  expect_failures = [var.admin_origin]
}
