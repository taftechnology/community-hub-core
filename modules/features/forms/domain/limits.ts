/** Limits for forms and submissions (spec: Field types, form limits). */
export const MAX_ANSWERABLE_FIELDS = 60;
export const MAX_OPTIONS = 100;
export const OPTION_LABEL_MAX = 100;
export const OPTION_VALUE_MAX = 100;
export const MAX_FORMS_PER_COMMUNITY = 200;
export const MAX_SUBMISSIONS_PER_FORM = 10_000;
export const ANSWERS_MAX_BYTES = 48 * 1024;
export const BODY_MAX_BYTES = 64 * 1024;
export const REPEATER_MAX_ROWS = 20;
export const REPEATER_MAX_COLUMNS = 8;
export const EXPORT_MAX_ROWS = 5_000;

/** Conditional logic (spec B): a rule lists 1 to this many values. */
export const RULE_VALUES_MAX = 20;
/** File fields (spec C): fixed rules, not settings. */
export const MAX_FILE_FIELDS = 3;
export const FILE_MAX_BYTES = 10_485_760;
/** The eleven content types a visitor's file may declare (O3). The server checks the bytes, never the name. */
export const FILE_CONTENT_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/plain",
  "text/csv",
] as const;
/** The extensions a file field accepts (the builder's `accept` list). */
export const FILE_EXTENSIONS = [
  ".pdf",
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".txt",
  ".csv",
] as const;

export const LABEL_MAX = 200;
export const HELP_MAX = 300;
export const PLACEHOLDER_MAX = 100;
export const TITLE_MAX = 120;
export const DESCRIPTION_MAX = 1_000;
export const CONFIRMATION_MESSAGE_MAX = 500;

export const NAME_PART_MAX = 100;
export const TEXT_MAX = 500;
export const EMAIL_MAX = 254;
export const PHONE_MAX = 32;
export const TEXTAREA_MAX = 5_000;

export const DATE_YEAR_MIN = 1900;
export const DATE_YEAR_MAX = 2100;

export const DEFAULT_CONFIRMATION_MESSAGE = "Thank you. We have received your message.";
export const DEFAULT_TIME_ZONE = "Australia/Sydney";
export const ADULT_AGE = 18;
