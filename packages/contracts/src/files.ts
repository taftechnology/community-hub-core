import { z } from "zod";

const slug = z.string().min(1);

/** Seconds a presigned upload stays valid. The files service signs for the same time. */
export const FILE_UPLOAD_EXPIRES_SECONDS = 600;

export const FILE_REJECTED_REASONS = ["type", "size", "missing", "changed"] as const;
export type FileRejectedReason = (typeof FILE_REJECTED_REASONS)[number];

export const filesUploadBody = z
  .object({
    communitySlug: slug,
    purpose: z.string().min(1).max(64),
    contentType: z.string().min(1).max(127),
    size: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export type FilesUploadBody = z.infer<typeof filesUploadBody>;

export const filesUploadResponse = z
  .object({
    uploadId: z.string().uuid(),
    url: z.string().url(),
    fields: z.record(z.string(), z.string()),
    expiresAt: z.string(),
  })
  .strict();

export type FilesUploadResponse = z.infer<typeof filesUploadResponse>;

export const filesCompleteBody = z
  .object({
    communitySlug: slug,
    uploadId: z.string().uuid(),
  })
  .strict();

export type FilesCompleteBody = z.infer<typeof filesCompleteBody>;

export const filesCompleteResponse = z.object({ fileId: z.string().uuid() }).strict();

export type FilesCompleteResponse = z.infer<typeof filesCompleteResponse>;

export const filesRejectedResponse = z
  .object({
    error: z.literal("file_rejected"),
    reason: z.enum(FILE_REJECTED_REASONS),
  })
  .strict();

export type FilesRejectedResponse = z.infer<typeof filesRejectedResponse>;
