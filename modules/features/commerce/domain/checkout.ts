// What the website's checkout asks for, and what the page a buyer comes back to is told (spec
// 2026-12-28-commerce, "Buying").

import { normaliseEmail, normaliseName, normalisePhone, PeopleError } from "@community-hub/people";

import { CommerceError } from "./error.js";
import { line, paragraph } from "./text.js";
import type { OrderState } from "./values.js";

/** The most one order may come to: A$10,000.00. */
export const ORDER_MAX_CENTS = 1_000_000;

/** What binds a sealed value to its column, and the purpose of the email's blind index. */
export const ORDER_LABELS = {
  name: "commerce.shop_orders.name",
  email: "commerce.shop_orders.email",
  phone: "commerce.shop_orders.phone",
  note: "commerce.shop_orders.note",
} as const;

/** Two names of 80 characters and the space between them. */
const MAX_FULL_NAME = 161;
const MAX_EMAIL = 254;
const MAX_PHONE = 40;
const MAX_NOTE = 500;

export interface BuyerDetails {
  /** The full name as one line. */
  readonly name: string;
  readonly email: string;
  /** Without brackets and hyphens, as a contact's phone is checked. */
  readonly phone: string | null;
  readonly note: string | null;
}

export interface RawBuyerDetails {
  readonly name: string;
  readonly email: string;
  readonly phone?: string | null | undefined;
  readonly note?: string | null | undefined;
}

/** The given and family names, split at the first space, or null when there are not two. */
export function splitName(name: string): { given: string; family: string } | null {
  const at = name.indexOf(" ");
  if (at <= 0) {
    return null;
  }
  const family = name.slice(at + 1).trim();
  return family === "" ? null : { given: name.slice(0, at), family };
}

/**
 * The details as they are kept, or `invalid_input`. A name, email and phone pass the rules a
 * contact is held to, so that a paid order can be linked to one.
 */
export function parseBuyer(input: RawBuyerDetails): BuyerDetails {
  const name = line(input.name, MAX_FULL_NAME);
  const names = name === null ? null : splitName(name);
  const typedEmail = line(input.email, MAX_EMAIL);
  const typedPhone = line(input.phone, MAX_PHONE);
  const note = paragraph(input.note, MAX_NOTE);
  if (name === null || names === null || typedEmail === null) {
    throw new CommerceError("invalid_input");
  }
  try {
    normaliseName(names.given);
    normaliseName(names.family);
    const email = normaliseEmail(typedEmail);
    const phone = typedPhone === null ? null : typedPhone.replace(/[()-]/g, "").trim();
    if (phone !== null) {
      normalisePhone(phone);
    }
    return { name, email, phone, note };
  } catch (error) {
    if (error instanceof PeopleError) {
      throw new CommerceError("invalid_input");
    }
    throw error;
  }
}

export type ReturnState = "confirming" | "paid" | "not_paid";

/**
 * What the return page says. Only an order that Stripe's event placed is paid. A held payment is
 * still being confirmed, whatever was taken, until staff accept it.
 */
export function returnState(
  order: OrderState,
  payment: "pending" | "paid" | "failed",
): ReturnState {
  if (order === "placed") {
    return "paid";
  }
  return order === "waiting" && payment === "failed" ? "not_paid" : "confirming";
}
