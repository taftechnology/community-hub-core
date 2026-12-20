import { CERTIFICATE_DELIVERY_METHODS, CERTIFICATE_STATUSES } from "../db/schema.js";

/** The six document types the installed app offers. Laravel accepts any string; a list keeps a child's name out of a field every row shows. */
export const DOCUMENT_TYPES = [
  "Baptismal Certificate",
  "Confirmation Certificate",
  "Marriage Certificate",
  "First Communion Certificate",
  "Sponsorship Letter",
  "Other",
] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

export type CertificateStatus = (typeof CERTIFICATE_STATUSES)[number];
export type DeliveryMethod = (typeof CERTIFICATE_DELIVERY_METHODS)[number];

export const MAX_PERSON = 255;
export const MAX_PURPOSE = 2000;
export const DEFAULT_ESTIMATED_DAYS = 5;
export const MIN_ESTIMATED_DAYS = 0;
export const MAX_ESTIMATED_DAYS = 365;
/** A requester may cancel only a request still being worked. */
export const CANCELLABLE_STATUSES: readonly CertificateStatus[] = ["PENDING", "PROCESSING"];
export const HISTORY_LIMIT = 200;
export const STAFF_LIST_LIMIT = 500;

export interface CertificateInput {
  readonly documentType: DocumentType;
  readonly person: string;
  readonly purpose: string | null;
  readonly delivery: DeliveryMethod;
}

export type FieldErrors = Record<string, string[]>;

export type ParsedRequest =
  | { readonly ok: true; readonly value: CertificateInput }
  | { readonly ok: false; readonly errors: FieldErrors };

/** True when the text holds a control character. A purpose may hold tabs and line breaks; a name may not. */
function hasControl(text: string, allowLayout: boolean): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const control = code <= 0x1f || code === 0x7f;
    if (control && !(allowLayout && (code === 0x09 || code === 0x0a || code === 0x0d))) {
      return true;
    }
  }
  return false;
}

const length = (text: string): number => Array.from(text).length;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates an app body the way Laravel does, with Laravel's messages. Laravel trims strings, turns an
 * empty one into null and ignores keys it does not name; so does this. A missing `purpose` is accepted
 * (Laravel answers 500).
 */
export function parseCertificateBody(body: unknown): ParsedRequest {
  const source = isRecord(body) ? body : {};
  const errors: FieldErrors = {};
  const fail = (field: string, message: string): void => {
    (errors[field] ??= []).push(message);
  };
  const read = (field: string): { present: boolean; text: string | null; bad: boolean } => {
    const raw = source[field];
    if (raw === undefined || raw === null) {
      return { present: false, text: null, bad: false };
    }
    if (typeof raw !== "string") {
      return { present: true, text: null, bad: true };
    }
    const text = raw.trim();
    return text === ""
      ? { present: false, text: null, bad: false }
      : { present: true, text, bad: false };
  };

  const documentType = read("documentType");
  if (!documentType.present) {
    fail("documentType", "The document type field is required.");
  } else if (documentType.bad) {
    fail("documentType", "The document type field must be a string.");
  } else if (!(DOCUMENT_TYPES as readonly string[]).includes(documentType.text ?? "")) {
    fail("documentType", "The selected document type is invalid.");
  }

  const person = read("person");
  if (!person.present) {
    fail("person", "The person field is required.");
  } else if (person.bad) {
    fail("person", "The person field must be a string.");
  } else if (length(person.text ?? "") > MAX_PERSON) {
    fail("person", `The person field must not be greater than ${MAX_PERSON} characters.`);
  } else if (hasControl(person.text ?? "", false)) {
    fail("person", "The person field format is invalid.");
  }

  const purpose = read("purpose");
  if (purpose.bad) {
    fail("purpose", "The purpose field must be a string.");
  } else if (purpose.present && length(purpose.text ?? "") > MAX_PURPOSE) {
    fail("purpose", `The purpose field must not be greater than ${MAX_PURPOSE} characters.`);
  } else if (purpose.present && hasControl(purpose.text ?? "", true)) {
    fail("purpose", "The purpose field format is invalid.");
  }

  const delivery = read("delivery");
  if (!delivery.present) {
    fail("delivery", "The delivery field is required.");
  } else if (delivery.bad) {
    fail("delivery", "The delivery field must be a string.");
  } else if (!(CERTIFICATE_DELIVERY_METHODS as readonly string[]).includes(delivery.text ?? "")) {
    fail("delivery", "The selected delivery is invalid.");
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      documentType: documentType.text as DocumentType,
      person: person.text as string,
      purpose: purpose.text,
      delivery: delivery.text as DeliveryMethod,
    },
  };
}

const REFERENCE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/**
 * `REQ-` and six characters of `A-Z0-9`. A byte at or above 252 is skipped, so every character is
 * equally likely (252 is the largest multiple of 36 below 256).
 */
export function newReference(random: (length: number) => Uint8Array): string {
  let out = "";
  while (out.length < 6) {
    for (const byte of random(8)) {
      if (byte < 252 && out.length < 6) {
        out += REFERENCE_ALPHABET[byte % 36];
      }
    }
  }
  return `REQ-${out}`;
}

export function isStatus(value: unknown): value is CertificateStatus {
  return typeof value === "string" && (CERTIFICATE_STATUSES as readonly string[]).includes(value);
}
