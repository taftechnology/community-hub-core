import { z } from "zod";

export const readAccountProfileBody = z.object({}).strict();
export type ReadAccountProfileBody = z.infer<typeof readAccountProfileBody>;

export const readAccountProfileResponse = z
  .object({
    name: z.string().nullable(),
    email: z.string(),
  })
  .strict();
export type ReadAccountProfileResponse = z.infer<typeof readAccountProfileResponse>;

export const updateAccountNameBody = z
  .object({
    name: z.string(),
  })
  .strict();
export type UpdateAccountNameBody = z.infer<typeof updateAccountNameBody>;

export const updateAccountNameResponse = z
  .object({
    name: z.string(),
  })
  .strict();
export type UpdateAccountNameResponse = z.infer<typeof updateAccountNameResponse>;

export const startEmailChangeBody = z
  .object({
    newEmail: z.string(),
  })
  .strict();
export type StartEmailChangeBody = z.infer<typeof startEmailChangeBody>;

export const startEmailChangeResponse = z.object({}).strict();
export type StartEmailChangeResponse = z.infer<typeof startEmailChangeResponse>;

export const confirmEmailChangeBody = z
  .object({
    code: z.string(),
  })
  .strict();
export type ConfirmEmailChangeBody = z.infer<typeof confirmEmailChangeBody>;

export const confirmEmailChangeResponse = z
  .object({
    email: z.string(),
  })
  .strict();
export type ConfirmEmailChangeResponse = z.infer<typeof confirmEmailChangeResponse>;

export const cancelEmailChangeBody = z.object({}).strict();
export type CancelEmailChangeBody = z.infer<typeof cancelEmailChangeBody>;

export const endAllSessionsBody = z.object({}).strict();
export type EndAllSessionsBody = z.infer<typeof endAllSessionsBody>;

export const ACCOUNT_ERROR_CODES = [
  "invalid_request",
  "name_invalid",
  "email_invalid",
  "fresh_required",
  "recovery_session",
  "operator_account",
  "code_invalid",
  "email_unavailable",
] as const;

export type AccountErrorCode = (typeof ACCOUNT_ERROR_CODES)[number];

export const accountErrorBody = z
  .object({
    error: z.enum(ACCOUNT_ERROR_CODES),
  })
  .strict();
export type AccountErrorBody = z.infer<typeof accountErrorBody>;
