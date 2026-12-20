import { z } from "zod";

const uuid = z.string().uuid();
const communitySlug = z.string().min(1).max(100);

/** The statuses of a certificate request, as the clear `status` column holds them. */
export const CERTIFICATION_STATUSES = [
  "PENDING",
  "PROCESSING",
  "COMPLETED",
  "CANCELLED",
  "REJECTED",
] as const;
export type CertificationStatus = (typeof CERTIFICATION_STATUSES)[number];
export const certificationStatus = z.enum(CERTIFICATION_STATUSES);

export const CERTIFICATION_DELIVERY_METHODS = ["EMAIL", "PICKUP"] as const;

/** The three fields of a child's request, opened one at a time by a Community Admin. */
export const CERTIFICATION_CHILD_FIELDS = ["documentType", "person", "purpose"] as const;
export type CertificationChildField = (typeof CERTIFICATION_CHILD_FIELDS)[number];

export const MIN_ESTIMATED_DAYS = 0;
export const MAX_ESTIMATED_DAYS = 365;

export const certificationsListBody = z
  .object({ communitySlug, status: certificationStatus.optional() })
  .strict();
export type CertificationsListBody = z.infer<typeof certificationsListBody>;

export const certificationsListResponse = z
  .object({
    rows: z.array(
      z
        .object({
          id: uuid,
          referenceNo: z.string(),
          isChild: z.boolean(),
          /** An adult's request only. A child's is null: the server never opened it. */
          documentType: z.string().nullable(),
          deliveryMethod: z.enum(CERTIFICATION_DELIVERY_METHODS),
          status: certificationStatus,
          estimatedDays: z.number().int(),
          hasPdf: z.boolean(),
          createdAt: z.string(),
          requester: z
            .object({
              name: z.string().nullable(),
              email: z.string().nullable(),
              deleted: z.boolean(),
            })
            .strict(),
        })
        .strict(),
    ),
    truncated: z.boolean(),
    stats: z
      .object({
        total: z.number().int(),
        pending: z.number().int(),
        processing: z.number().int(),
        completed: z.number().int(),
      })
      .strict(),
    timeZone: z.string().nullable(),
  })
  .strict();
export type CertificationsListResponse = z.infer<typeof certificationsListResponse>;

export const certificationsReadBody = z.object({ communitySlug, id: uuid }).strict();
export type CertificationsReadBody = z.infer<typeof certificationsReadBody>;
export const certificationsReadResponse = z
  .object({
    id: uuid,
    documentType: z.string(),
    person: z.string(),
    purpose: z.string().nullable(),
  })
  .strict();
export type CertificationsReadResponse = z.infer<typeof certificationsReadResponse>;

export const certificationsStatusBody = z
  .object({
    communitySlug,
    id: uuid,
    status: certificationStatus,
    estimatedDays: z.number().int().min(MIN_ESTIMATED_DAYS).max(MAX_ESTIMATED_DAYS),
  })
  .strict();
export type CertificationsStatusBody = z.infer<typeof certificationsStatusBody>;
export const certificationsStatusResponse = z.object({ updated: z.literal(true) }).strict();
export type CertificationsStatusResponse = z.infer<typeof certificationsStatusResponse>;

export const certificationsAttachBody = z
  .object({ communitySlug, id: uuid, fileId: uuid })
  .strict();
export type CertificationsAttachBody = z.infer<typeof certificationsAttachBody>;
export const certificationsAttachResponse = z.object({ attached: z.literal(true) }).strict();
export type CertificationsAttachResponse = z.infer<typeof certificationsAttachResponse>;

export const certificationsOpenBody = z.object({ communitySlug, id: uuid }).strict();
export type CertificationsOpenBody = z.infer<typeof certificationsOpenBody>;
export const certificationsOpenResponse = z.object({ url: z.string().min(1) }).strict();
export type CertificationsOpenResponse = z.infer<typeof certificationsOpenResponse>;

export const certificationsDeleteBody = z.object({ communitySlug, id: uuid }).strict();
export type CertificationsDeleteBody = z.infer<typeof certificationsDeleteBody>;
export const certificationsDeleteResponse = z.object({ deleted: z.literal(true) }).strict();
export type CertificationsDeleteResponse = z.infer<typeof certificationsDeleteResponse>;

export const certificationsChildFieldViewBody = z
  .object({ communitySlug, id: uuid, field: z.enum(CERTIFICATION_CHILD_FIELDS) })
  .strict();
export type CertificationsChildFieldViewBody = z.infer<typeof certificationsChildFieldViewBody>;
export const certificationsChildFieldViewResponse = z
  .object({ value: z.string().nullable() })
  .strict();
export type CertificationsChildFieldViewResponse = z.infer<
  typeof certificationsChildFieldViewResponse
>;
