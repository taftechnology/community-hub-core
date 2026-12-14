import { isValidAbn } from "./abn.js";
import { GivingError } from "./error.js";

export const RECEIPT_WORDING_MAX = 2000;
export const LEGAL_NAME_MAX = 120;
/** A status refresh runs at most once a minute per community. */
export const STATUS_REFRESH_INTERVAL_MS = 60_000;

export const ACCOUNT_STATUSES = ["not_set_up", "in_progress", "ready", "restricted"] as const;
export type AccountState = (typeof ACCOUNT_STATUSES)[number];

export type Capability = "active" | "pending" | "inactive";

export interface ProviderAccountRead {
  readonly charges: Capability;
  readonly payouts: Capability;
  readonly requirementsDue: number;
}

/**
 * The spec's status table. Ready needs charges and payouts both active. An account that was Ready
 * and is now not is Restricted, and stays Restricted until both are active again. Anything else
 * with an account is In progress. With no account the state is Not set up (and no read happens).
 */
export function mapAccountStatus(read: ProviderAccountRead, previous: AccountState): AccountState {
  if (read.charges === "active" && read.payouts === "active") {
    return "ready";
  }
  if (previous === "ready" || previous === "restricted") {
    return "restricted";
  }
  return "in_progress";
}

export interface SettingsInput {
  readonly legalName: string | null;
  readonly abn: string | null;
  readonly isDgr: boolean;
  readonly receiptPrefix: string;
  readonly useDefaultWording: boolean;
  readonly wording: string | null;
}

function codePoints(value: string): number {
  return [...value].length;
}

/** Validates the receipt details. The same rules the database checks apply. */
export function validateSettings(input: SettingsInput): SettingsInput {
  const legalName = input.legalName === null ? null : input.legalName.trim();
  if (legalName !== null && (codePoints(legalName) < 1 || codePoints(legalName) > LEGAL_NAME_MAX)) {
    throw new GivingError("invalid_input");
  }
  const abn = input.abn;
  if (abn !== null && !isValidAbn(abn)) {
    throw new GivingError("invalid_input");
  }
  // No tax claim without an ABN.
  if (input.isDgr && abn === null) {
    throw new GivingError("invalid_input");
  }
  if (!/^[A-Za-z0-9]{1,10}$/.test(input.receiptPrefix)) {
    throw new GivingError("invalid_input");
  }
  let wording: string | null = null;
  if (input.wording !== null) {
    if (input.wording.trim().length === 0 || codePoints(input.wording) > RECEIPT_WORDING_MAX) {
      throw new GivingError("invalid_input");
    }
    wording = input.wording;
  }
  // Own wording chosen means the wording must exist.
  if (!input.useDefaultWording && wording === null) {
    throw new GivingError("invalid_input");
  }
  return {
    legalName,
    abn,
    isDgr: input.isDgr,
    receiptPrefix: input.receiptPrefix,
    useDefaultWording: input.useDefaultWording,
    wording,
  };
}

/**
 * The community's name as the payment provider may hold it: public text of 1 to 120 characters
 * with no `@`, no web address and no run of seven digits. Anything else is taken out; a name that
 * leaves nothing becomes "Community".
 */
export function publicDisplayName(name: string): string {
  const cleaned = name
    .replace(/@/g, " ")
    .replace(/[A-Za-z][A-Za-z0-9+.-]*:\/\/\S*/g, " ")
    .replace(/:\/\//g, " ")
    .replace(/[0-9]{7,}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const clipped = [...cleaned].slice(0, LEGAL_NAME_MAX).join("").trim();
  return clipped === "" ? "Community" : clipped;
}
