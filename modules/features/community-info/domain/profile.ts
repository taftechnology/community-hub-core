import { DENOMINATIONS } from "../db/schema.js";

/** The limits of the spec's panel table, in characters. */
export const LIMITS = {
  siteTitle: 120,
  siteDescription: 500,
  missionStatement: 1000,
  description: 5000,
  physicalAddress: 300,
  mailingAddress: 300,
  phone: 40,
  emergencyPhone: 40,
  fax: 40,
  generalEmail: 254,
  website: 300,
} as const;

/** What a save asks for. Every field is present; an unset optional one is null or empty. */
export interface ProfileInput {
  readonly siteTitle: string;
  readonly siteDescription: string | null;
  readonly denomination: string | null;
  readonly missionStatement: string | null;
  readonly description: string | null;
  readonly physicalAddress: string | null;
  readonly mailingAddress: string | null;
  readonly phone: string | null;
  readonly emergencyPhone: string | null;
  readonly fax: string | null;
  readonly generalEmail: string | null;
  readonly website: string | null;
  readonly timeZone: string;
}

/** A checked and normalised profile: trimmed, empty optional fields null, the zone canonical. */
export interface Profile {
  readonly siteTitle: string;
  readonly siteDescription: string | null;
  readonly denomination: (typeof DENOMINATIONS)[number] | null;
  readonly missionStatement: string | null;
  readonly description: string | null;
  readonly physicalAddress: string | null;
  readonly mailingAddress: string | null;
  readonly phone: string | null;
  readonly emergencyPhone: string | null;
  readonly fax: string | null;
  readonly generalEmail: string | null;
  readonly website: string | null;
  readonly timeZone: string;
}

export type ProfileField = keyof ProfileInput;

export type ProfileResult =
  | { readonly ok: true; readonly value: Profile }
  | { readonly ok: false; readonly errors: Readonly<Partial<Record<ProfileField, string>>> };

export function isValidTimeZone(zone: unknown): zone is string {
  if (typeof zone !== "string" || zone.length === 0 || zone.length > 64) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The zone as the runtime names it, so "australia/sydney" is stored as "Australia/Sydney". */
export function canonicalTimeZone(zone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: zone }).resolvedOptions().timeZone;
}

const PHONE = /^[0-9 +()-]+$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_ANY = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_NOT_BREAK = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const FIELD_NAMES: Record<ProfileField, string> = {
  siteTitle: "Site Title",
  siteDescription: "Site description",
  denomination: "Denomination",
  missionStatement: "Mission statement",
  description: "Description",
  physicalAddress: "Physical address",
  mailingAddress: "Mailing address",
  phone: "Phone",
  emergencyPhone: "Emergency phone",
  fax: "Fax",
  generalEmail: "General email",
  website: "Website",
  timeZone: "Time zone",
};

function tooLong(field: keyof typeof LIMITS): string {
  return `${FIELD_NAMES[field]} must be ${LIMITS[field].toLocaleString("en-AU")} characters or fewer`;
}

function isHttpAddress(value: string): boolean {
  if (!/^https?:\/\/[^\s]+$/.test(value)) {
    return false;
  }
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname !== "";
  } catch {
    return false;
  }
}

/**
 * Checks and normalises a save. Collects every invalid field, so one answer shows all of them.
 * The messages are fixed text: none holds a value.
 */
export function validateProfile(input: ProfileInput): ProfileResult {
  const errors: Partial<Record<ProfileField, string>> = {};

  // Line breaks are normalised to "\n" and the ends trimmed. Text with a control character other
  // than a line break or tab is refused, and in a one-line field any control character is.
  function clean(
    field: ProfileField,
    raw: string | null,
    multiline: boolean,
  ): string | null | undefined {
    if (raw === null) {
      return null;
    }
    const text = (multiline ? raw.replace(/\r\n?/g, "\n") : raw).trim();
    if ((multiline ? CONTROL_NOT_BREAK : CONTROL_ANY).test(text)) {
      errors[field] = `${FIELD_NAMES[field]} has a character that cannot be saved`;
      return undefined;
    }
    return text;
  }

  function optional(
    field: Exclude<
      ProfileField,
      "siteTitle" | "timeZone" | "denomination" | "phone" | "emergencyPhone" | "fax"
    >,
    raw: string | null,
    multiline: boolean,
  ): string | null {
    const text = clean(field, raw, multiline);
    if (text === undefined || text === null || text === "") {
      return null;
    }
    if (field in LIMITS && text.length > LIMITS[field as keyof typeof LIMITS]) {
      errors[field] = tooLong(field as keyof typeof LIMITS);
      return null;
    }
    return text;
  }

  function phone(field: "phone" | "emergencyPhone" | "fax", raw: string | null): string | null {
    const text = clean(field, raw, false);
    if (text === undefined || text === null || text === "") {
      return null;
    }
    if (text.length > LIMITS[field]) {
      errors[field] = tooLong(field);
    } else if (!PHONE.test(text)) {
      errors[field] = `${FIELD_NAMES[field]} can have digits, spaces and + ( ) - only`;
    }
    return errors[field] === undefined ? text : null;
  }

  let siteTitle = "";
  const title = clean("siteTitle", input.siteTitle, false);
  if (title !== undefined) {
    if (title === null || title === "") {
      errors.siteTitle = "Enter a Site Title";
    } else if (title.length > LIMITS.siteTitle) {
      errors.siteTitle = tooLong("siteTitle");
    } else {
      siteTitle = title;
    }
  }

  const siteDescription = optional("siteDescription", input.siteDescription, true);
  const missionStatement = optional("missionStatement", input.missionStatement, true);
  const description = optional("description", input.description, true);
  const physicalAddress = optional("physicalAddress", input.physicalAddress, true);
  const mailingAddress = optional("mailingAddress", input.mailingAddress, true);

  let denomination: Profile["denomination"] = null;
  const denominationText = input.denomination === null ? "" : input.denomination.trim();
  if (denominationText !== "") {
    const match = DENOMINATIONS.find((value) => value === denominationText);
    if (match === undefined) {
      errors.denomination = "Choose a denomination from the list";
    } else {
      denomination = match;
    }
  }

  const phoneValue = phone("phone", input.phone);
  const emergencyPhone = phone("emergencyPhone", input.emergencyPhone);
  const fax = phone("fax", input.fax);

  let generalEmail: string | null = null;
  const emailText = clean("generalEmail", input.generalEmail, false);
  if (emailText !== undefined && emailText !== null && emailText !== "") {
    if (emailText.length > LIMITS.generalEmail) {
      errors.generalEmail = tooLong("generalEmail");
    } else if (!EMAIL.test(emailText)) {
      errors.generalEmail = "Enter a valid email address";
    } else {
      generalEmail = emailText;
    }
  }

  let website: string | null = null;
  const websiteText = clean("website", input.website, false);
  if (websiteText !== undefined && websiteText !== null && websiteText !== "") {
    if (websiteText.length > LIMITS.website) {
      errors.website = tooLong("website");
    } else if (!isHttpAddress(websiteText)) {
      errors.website = "Enter an address that starts with http:// or https://";
    } else {
      website = websiteText;
    }
  }

  let timeZone = "";
  const zoneText = input.timeZone.trim();
  if (!isValidTimeZone(zoneText)) {
    errors.timeZone = "Choose a time zone from the list";
  } else {
    timeZone = canonicalTimeZone(zoneText);
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      siteTitle,
      siteDescription,
      denomination,
      missionStatement,
      description,
      physicalAddress,
      mailingAddress,
      phone: phoneValue,
      emergencyPhone,
      fax,
      generalEmail,
      website,
      timeZone,
    },
  };
}
