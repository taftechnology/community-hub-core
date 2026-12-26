variable "aws_region" {
  type        = string
  description = "AWS region for the admin bucket. Must stay in Australia."

  validation {
    condition     = var.aws_region == "ap-southeast-2"
    error_message = "admin static files must stay in ap-southeast-2."
  }
}

variable "name" {
  type = string
}

variable "environment" {
  type = string
}

variable "project" {
  type = string
}

variable "zone_name" {
  type        = string
  description = "Existing public zone name. The hostname is admin plus this name."
}

variable "zone_id" {
  type        = string
  description = "Existing public hosted zone id. This module does not create a zone."
}

variable "upload_origin" {
  type        = string
  description = "The private files bucket's Sydney host. connect-src allows exactly this one origin, so the admin site can post uploads to it."

  validation {
    condition     = can(regex("^https://[a-z0-9][a-z0-9-]*[a-z0-9]\\.s3\\.ap-southeast-2\\.amazonaws\\.com$", var.upload_origin))
    error_message = "upload_origin must be one bucket's https://<bucket>.s3.ap-southeast-2.amazonaws.com host."
  }
}

variable "public_files_origin" {
  type        = string
  description = "The public files origin. img-src allows it, self and blob: only, so saved logos and pictures load."

  validation {
    condition     = can(regex("^https://files(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?){2,}$", var.public_files_origin))
    error_message = "public_files_origin must be the https://files.<zone> origin, with no path."
  }
}
