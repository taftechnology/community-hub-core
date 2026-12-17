export const COMMUNITY_INFO_ERROR_CODES = [
  "invalid_input",
  "invalid_fields",
  "version_conflict",
] as const;

export type CommunityInfoErrorCode = (typeof COMMUNITY_INFO_ERROR_CODES)[number];

/**
 * A refusal of a Community Info operation. `fields` names each invalid field with a fixed message
 * that holds no value, so an error can be logged, answered and shown without carrying one out.
 */
export class CommunityInfoError extends Error {
  readonly code: CommunityInfoErrorCode;
  readonly fields: Readonly<Record<string, string>>;

  constructor(code: CommunityInfoErrorCode, fields: Readonly<Record<string, string>> = {}) {
    super(code);
    this.name = "CommunityInfoError";
    this.code = code;
    this.fields = { ...fields };
  }
}
