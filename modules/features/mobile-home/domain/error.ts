import type { RefusalCode } from "./validate.js";

export const MOBILE_HOME_ERROR_CODES = [
  "invalid_input",
  "invalid_fields",
  "version_conflict",
  "too_many_posts",
  "form_not_found",
  "not_found",
] as const;

export type MobileHomeErrorCode = (typeof MOBILE_HOME_ERROR_CODES)[number];

/**
 * A refusal of a mobile home operation. `fields` names each invalid field by path with a fixed
 * message that holds no value, so an error can be logged, answered and shown without carrying one.
 * `refusal` is set on `invalid_fields` and says which kind of refusal the domain gave.
 */
export class MobileHomeError extends Error {
  readonly code: MobileHomeErrorCode;
  readonly fields: Readonly<Record<string, string>>;
  readonly refusal: RefusalCode | null;

  constructor(
    code: MobileHomeErrorCode,
    fields: Readonly<Record<string, string>> = {},
    refusal: RefusalCode | null = null,
  ) {
    super(code);
    this.name = "MobileHomeError";
    this.code = code;
    this.fields = { ...fields };
    this.refusal = refusal;
  }
}
