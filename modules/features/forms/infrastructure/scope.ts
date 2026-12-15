import { FormsError } from "../domain/error.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The tenant a call runs in. Every repository function takes one and opens its own transaction. */
export interface FormScope {
  readonly orgId: string;
  readonly communityId: string;
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

/** A malformed id is a refusal that names nothing. */
export function requireUuid(value: unknown): string {
  if (!isUuid(value)) {
    throw new FormsError("invalid_input");
  }
  return value;
}

export function requireScope(scope: FormScope): FormScope {
  requireUuid(scope.orgId);
  requireUuid(scope.communityId);
  return scope;
}
