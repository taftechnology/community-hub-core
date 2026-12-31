export type WebsiteErrorCode =
  | "already_exists"
  | "not_found"
  | "published"
  | "busy"
  | "address_taken"
  | "address_invalid"
  | "limit_reached"
  | "refused"
  | "unreachable";

export class WebsiteError extends Error {
  readonly code: WebsiteErrorCode;
  /** Free addresses to offer, for a refused one. */
  readonly suggestions: readonly string[];

  constructor(code: WebsiteErrorCode, suggestions: readonly string[] = []) {
    super(code);
    this.name = "WebsiteError";
    this.code = code;
    this.suggestions = suggestions;
  }
}
