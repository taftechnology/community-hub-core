import { decideFamilyMember } from "@community-hub/people";

// The body of the app's "add a family member" call (spec 2026-12-20-mobile-family-members). It reads
// Laravel's keys and the new optional ones, treats an empty string as missing, and answers one
// message per field in Laravel's words. It never repeats a value it was sent: a message names the
// field only. The rules about who is a child and what is stored belong to the people module; this
// file only decides what was sent and in which type.

export type FieldErrors = Record<string, string[]>;

export type FamilyAddFields = {
  givenName: string;
  familyName: string;
  /** The name came from `first_name` and `last_name`, so a name error is theirs. */
  namesFromParts: boolean;
  relationship: string;
  /** The people module's lower-case value, or null. */
  gender: string | null;
  dateOfBirth: string | null;
  birthYear: number | null;
  isChild: boolean | undefined;
  /** An adult's own details. For a child they are null: never read, checked or kept. */
  email: string | null;
  phone: string | null;
  address: string | null;
};

export type ParsedFamilyAdd =
  | { readonly ok: true; readonly value: FamilyAddFields }
  | { readonly ok: false; readonly errors: FieldErrors };

export const CONTACT_PARISH_MESSAGE = "Please contact your parish to add this person.";
export const YEAR_NEEDED_MESSAGE = "Enter the year of birth for anyone under 18.";

const NAME_MAX = 80;
const GENDERS = ["male", "female", "other"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasControl(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

type Read = { present: boolean; text: string | null; bad: boolean; raw: unknown };

// Missing: not sent, null, or a string that is empty after trimming. A value of another type is
// present and bad, so a caller can ask for the right message.
function read(source: Record<string, unknown>, field: string): Read {
  const raw = source[field];
  if (raw === undefined || raw === null) {
    return { present: false, text: null, bad: false, raw };
  }
  if (typeof raw !== "string") {
    return { present: true, text: null, bad: true, raw };
  }
  const text = raw.trim();
  return text === ""
    ? { present: false, text: null, bad: false, raw }
    : { present: true, text, bad: false, raw };
}

/** Laravel's `boolean` rule: true, false, 1, 0, "1" and "0". Anything else is an error. */
function readBoolean(
  source: Record<string, unknown>,
  field: string,
): { value: boolean | undefined; bad: boolean } {
  const raw = source[field];
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) {
    return { value: undefined, bad: false };
  }
  if (raw === true || raw === 1 || raw === "1") {
    return { value: true, bad: false };
  }
  if (raw === false || raw === 0 || raw === "0") {
    return { value: false, bad: false };
  }
  return { value: undefined, bad: true };
}

const FOUR_DIGITS = /^[0-9]{4}$/;

export function parseFamilyAddBody(
  body: unknown,
  now: Date,
  splitAtLastSpace: (name: string) => { given: string; family: string },
): ParsedFamilyAdd {
  const source = isRecord(body) ? body : {};
  const errors: FieldErrors = {};
  const fail = (field: string, message: string): void => {
    (errors[field] ??= []).push(message);
  };

  // The name: both first_name and last_name win over name; otherwise name is split at its last space.
  const first = read(source, "first_name");
  const last = read(source, "last_name");
  const nameField = read(source, "name");
  let givenName = "";
  let familyName = "";
  let namesFromParts = false;
  if (first.present && last.present) {
    namesFromParts = true;
    for (const [field, value, label] of [
      ["first_name", first, "first name"],
      ["last_name", last, "last name"],
    ] as const) {
      if (value.bad) {
        fail(field, `The ${label} field must be a string.`);
      } else if (Array.from(value.text ?? "").length > NAME_MAX) {
        fail(field, `The ${label} field must not be greater than ${NAME_MAX} characters.`);
      } else if (hasControl(value.text ?? "")) {
        fail(field, `The ${label} field format is invalid.`);
      }
    }
    givenName = first.text ?? "";
    familyName = last.text ?? "";
  } else if (!nameField.present) {
    fail("name", "The name field is required.");
  } else if (nameField.bad) {
    fail("name", "The name field must be a string.");
  } else {
    const split = splitAtLastSpace(nameField.text ?? "");
    givenName = split.given;
    familyName = split.family;
    if (Array.from(givenName).length > NAME_MAX || Array.from(familyName).length > NAME_MAX) {
      fail("name", `The name field must not be greater than ${NAME_MAX} characters.`);
    } else if (hasControl(givenName) || hasControl(familyName)) {
      fail("name", "The name field format is invalid.");
    }
  }

  const relationship = read(source, "relationship");
  if (!relationship.present) {
    fail("relationship", "The relationship field is required.");
  } else if (relationship.bad) {
    fail("relationship", "The relationship field must be a string.");
  }

  const gender = read(source, "gender");
  let genderValue: string | null = null;
  if (gender.bad) {
    fail("gender", "The gender field must be a string.");
  } else if (gender.present) {
    const lower = (gender.text ?? "").toLowerCase();
    if ((GENDERS as readonly string[]).includes(lower)) {
      genderValue = lower;
    } else {
      fail("gender", "The selected gender is invalid.");
    }
  }

  const dob = read(source, "dob");
  if (dob.bad) {
    fail("dob", "The dob field must be a string.");
  }

  const yearRaw = source.birth_year;
  let birthYear: number | null = null;
  if (
    yearRaw !== undefined &&
    yearRaw !== null &&
    !(typeof yearRaw === "string" && yearRaw.trim() === "")
  ) {
    if (
      typeof yearRaw === "number" &&
      Number.isInteger(yearRaw) &&
      yearRaw >= 1000 &&
      yearRaw <= 9999
    ) {
      birthYear = yearRaw;
    } else if (typeof yearRaw === "string" && FOUR_DIGITS.test(yearRaw.trim())) {
      birthYear = Number(yearRaw.trim());
    } else {
      fail("birth_year", "The birth year field must be a four-digit year.");
    }
  }

  const isChild = readBoolean(source, "is_child");
  if (isChild.bad) {
    fail("is_child", "The is child field must be true or false.");
  }

  // An adult's own details are checked for their type here; their form is the people module's. A
  // child's email, phone and address are not looked at, so nothing about them can be refused.
  const email = read(source, "email");
  const phone = read(source, "phone");
  const address = read(source, "address");
  let adult = false;
  if (Object.keys(errors).length === 0) {
    const decision = decideFamilyMember({
      dateOfBirth: dob.text,
      birthYear,
      isChild: isChild.value,
      relationship: relationship.text ?? "",
      now,
    });
    adult = decision.kind === "adult";
  }
  if (adult) {
    if (email.bad) {
      fail("email", "The email field must be a string.");
    }
    if (phone.bad) {
      fail("phone", "The phone field must be a string.");
    }
    if (address.bad) {
      fail("address", "The address field must be a string.");
    }
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: {
      givenName,
      familyName,
      namesFromParts,
      relationship: relationship.text ?? "",
      gender: genderValue,
      dateOfBirth: dob.text,
      birthYear,
      isChild: isChild.value,
      email: adult ? email.text : null,
      phone: adult ? phone.text : null,
      address: adult ? address.text : null,
    },
  };
}

/** The 422 message for a refusal the people module gave, and the field it belongs to. */
export function fieldErrorFor(code: string, namesFromParts: boolean): FieldErrors | null {
  const name = namesFromParts ? "first_name" : "name";
  switch (code) {
    case "invalid_name":
      return { [name]: ["The name field format is invalid."] };
    case "invalid_email":
      return { email: ["The email field must be a valid email address."] };
    case "invalid_phone":
      return { phone: ["The phone field format is invalid."] };
    case "invalid_address":
      return { address: ["The address field format is invalid."] };
    case "invalid_gender":
      return { gender: ["The selected gender is invalid."] };
    case "invalid_relationship":
      return { relationship: ["The selected relationship is invalid."] };
    case "invalid_date":
      return { dob: ["The dob field must be a valid date."] };
    case "date_in_future":
      return { dob: ["The dob field must be a date before or equal to today."] };
    case "child_date_conflict":
      return { is_child: ["This date of birth is not a child's."] };
    case "invalid_birth_year":
      return { birth_year: ["The birth year field must be a four-digit year."] };
    case "birth_year_in_future":
      return { birth_year: ["The birth year field must not be in the future."] };
    case "birth_year_not_a_child":
      return { birth_year: ["The birth year field must be a child's year of birth."] };
    case "year_needed":
      return { birth_year: [YEAR_NEEDED_MESSAGE] };
    case "label_contains_child_name":
    case "family_deleted":
      return { name: [CONTACT_PARISH_MESSAGE] };
    default:
      return null;
  }
}

/** The name shown in the family answers. The "-" a one-word name carries as its family name is no name. */
export function displayName(givenName: string, familyName: string): string {
  const family = familyName.trim() === "-" ? "" : familyName.trim();
  return `${givenName.trim()} ${family}`.trim();
}

/** The first letter of every word of the whole name, upper case, as Laravel's `getInitialsAttribute` does. */
export function initialsOf(givenName: string, familyName: string): string {
  return displayName(givenName, familyName)
    .split(/\s+/)
    .map((word) => Array.from(word)[0] ?? "")
    .join("")
    .toUpperCase();
}
