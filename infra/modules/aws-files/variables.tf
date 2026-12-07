variable "aws_region" {
  type        = string
  description = "AWS region for both file buckets and the files key. Must stay in Australia."

  validation {
    condition     = var.aws_region == "ap-southeast-2"
    error_message = "file storage must stay in ap-southeast-2."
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
  description = "Existing public zone name. The files hostname is files plus this name."
}

variable "zone_id" {
  type        = string
  description = "Existing public hosted zone id. This module does not create a zone."
}

variable "admin_origin" {
  type        = string
  description = "The admin site origin. It is the only origin the private bucket's CORS allows."

  validation {
    condition     = can(regex("^https://[a-z0-9][a-z0-9.-]*$", var.admin_origin))
    error_message = "admin_origin must be one https origin with no path."
  }
}
