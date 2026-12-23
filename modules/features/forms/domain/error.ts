export const FORMS_ERROR_CODES = [
  "invalid_input",
  "invalid_definition",
  "invalid_answers",
  "date_kind_required",
  "mapping_restricted",
  "form_limit",
  "not_found",
  "stale",
  "form_changed",
  "unavailable",
  "duplicate",
  "limit",
  "rule_invalid",
  "rule_unknown_field",
  "rule_self_reference",
  "rule_forward_reference",
  "rule_source_type",
  "rule_source_restricted",
  "rule_source_in_repeater",
  "rule_on_repeater_column",
  "rule_unknown_option",
  "rule_operator_mismatch",
  "file_field_invalid",
  "uploads_unavailable",
] as const;

export type FormsErrorCode = (typeof FORMS_ERROR_CODES)[number];

const FIELD_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** The one public key that is not a field key: the under-18 question. */
const PUBLIC_KEYS = new Set(["under_18"]);

/**
 * A refusal of a forms operation. Carries a code and the keys of the fields that failed, never a
 * value, a label or a message built from either. A key that is not shaped like a server-made field
 * key (a client-chosen unknown key, for example) is dropped, so it cannot carry a value out.
 */
export class FormsError extends Error {
  readonly code: FormsErrorCode;
  readonly fields: readonly string[];

  constructor(code: FormsErrorCode, fields: readonly string[] = []) {
    super(code);
    this.name = "FormsError";
    this.code = code;
    this.fields = [...new Set(fields.filter((k) => FIELD_KEY.test(k) || PUBLIC_KEYS.has(k)))];
  }
}
