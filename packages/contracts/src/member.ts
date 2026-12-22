import { z } from "zod";

const uuid = z.string().uuid();

/** The member token lasts 30 days from sign-in, and never refreshes (ADR 0039). */
export const MEMBER_TOKEN_SECONDS = 2_592_000;

/** The error codes the parishioner app sees from the member routes. */
export const MEMBER_ERROR_CODES = [
  "code_invalid",
  "account_blocked",
  "staff_account",
  "sole_guardian",
  "rate_limited",
] as const;
export type MemberErrorCode = (typeof MEMBER_ERROR_CODES)[number];

const email = z.string().trim().max(254).email();

/** Send a code: always answered 204, whether or not the address is known. */
export const memberStartBody = z.object({ community: uuid, email }).strict();
export type MemberStartBody = z.infer<typeof memberStartBody>;

/** A code is exactly six digits. Anything else is a 400 and never counts as a try. */
export const memberVerifyBody = z
  .object({ community: uuid, email, code: z.string().regex(/^\d{6}$/) })
  .strict();
export type MemberVerifyBody = z.infer<typeof memberVerifyBody>;

export const memberVerifyAnswer = z
  .object({
    token: z.string().min(1),
    expiresIn: z.literal(MEMBER_TOKEN_SECONDS),
    user: z.object({ id: uuid, name: z.string(), email: z.string() }).strict(),
  })
  .strict();
export type MemberVerifyAnswer = z.infer<typeof memberVerifyAnswer>;

/** Register: always answered 204, and signs nobody in. */
export const memberRegisterBody = z
  .object({
    community: uuid,
    name: z.string().trim().min(1).max(120),
    email,
    phone: z.string().trim().max(30).optional(),
  })
  .strict();
export type MemberRegisterBody = z.infer<typeof memberRegisterBody>;

export const memberDeleteBody = z.object({ community: uuid }).strict();
export type MemberDeleteBody = z.infer<typeof memberDeleteBody>;

export const memberDeleteAnswer = z.object({ deleted: z.literal(true) }).strict();
export type MemberDeleteAnswer = z.infer<typeof memberDeleteAnswer>;

/**
 * A parishioner's app passkey (ADR 0045): the authenticator's answers, each as base64url without
 * padding. A field the app sends besides these is ignored.
 */
const base64url = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[A-Za-z0-9_-]+$/);

export const appPasskeySetUpBody = z.object({
  clientDataJSON: base64url(4_096),
  attestationObject: base64url(12_288),
});
export type AppPasskeySetUpBody = z.infer<typeof appPasskeySetUpBody>;

export const appPasskeyConfirmBody = z.object({
  // A credential id is at most 1,023 bytes.
  credentialId: base64url(1_364),
  clientDataJSON: base64url(4_096),
  authenticatorData: base64url(2_048),
  signature: base64url(512),
});
export type AppPasskeyConfirmBody = z.infer<typeof appPasskeyConfirmBody>;

export const memberErrorAnswer = z.object({ error: z.enum(MEMBER_ERROR_CODES) }).strict();
export type MemberErrorAnswer = z.infer<typeof memberErrorAnswer>;
