// Checks and readers the operator screens that take a ticket and an address share.

// The server's own rule (packages/contracts, `ticketReference`).
export const TICKET_PATTERN = /^[A-Za-z0-9-]{3,32}$/;

// A light check, so a typo does not cost a passkey prompt. The server decides what is valid.
export function looksLikeAddress(value: string): boolean {
  if (value.length === 0 || value.length > 254 || /\s/.test(value)) {
    return false;
  }
  const at = value.indexOf("@");
  return at > 0 && at === value.lastIndexOf("@") && at < value.length - 1;
}

// The `error` code of an answer body, when it has one.
export function errorCode(body: unknown): string | undefined {
  if (typeof body === "object" && body !== null && "error" in body) {
    const code = (body as { error: unknown }).error;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

// The `code` of an issue answer body, when it has a non-empty one.
export function issuedCode(body: unknown): string | undefined {
  if (typeof body === "object" && body !== null && "code" in body) {
    const code = (body as { code: unknown }).code;
    return typeof code === "string" && code.length > 0 ? code : undefined;
  }
  return undefined;
}
