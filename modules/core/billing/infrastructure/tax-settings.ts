import { newId } from "@community-hub/db";
import type { Sql } from "postgres";

import type { StripeBilling } from "../domain/port.js";
import { readAccount, setAccountTaxRate, type BillingAccount } from "./accounts.js";
import {
  currentSettings,
  insertSettings,
  type BillingSettings,
  type InsertSettingsInput,
} from "./settings.js";

export type TaxSettingsErrorCode =
  "BILLING_SETTINGS_MISSING" | "BILLING_NOT_LINKED" | "BILLING_INVALID_SETTINGS";

export class TaxSettingsError extends Error {
  readonly code: TaxSettingsErrorCode;

  constructor(code: TaxSettingsErrorCode) {
    super(code);
    this.name = "TaxSettingsError";
    this.code = code;
  }
}

/** The repository calls, so a caller (the CLI's tests) can swap them. */
export interface TaxSettingsStore {
  currentSettings(sql: Sql): Promise<BillingSettings | null>;
  insertSettings(sql: Sql, input: InsertSettingsInput): Promise<BillingSettings>;
  readAccount(sql: Sql, organisationId: string): Promise<BillingAccount | null>;
  setAccountTaxRate(sql: Sql, organisationId: string, taxRateId: string): Promise<void>;
}

const defaultStore: TaxSettingsStore = {
  currentSettings,
  insertSettings,
  readAccount,
  setAccountTaxRate,
};

export interface TaxSettingsDeps {
  readonly platform: Sql;
  readonly stripe: StripeBilling;
  readonly store?: TaxSettingsStore | undefined;
}

export interface ChangeTaxSettingsInput {
  readonly gstRateBps: number;
  readonly pricesIncludeGst: boolean;
  // Carried over from the current row when not given.
  readonly trialDays?: number | undefined;
  readonly graceDays?: number | undefined;
  readonly note: string;
}

function inRange(value: number, max: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= max;
}

/**
 * Creates the Stripe TaxRate, then appends the settings row (the order is a
 * security pin: no row without a TaxRate). Nothing is written when validation fails.
 */
export async function changeTaxSettings(
  deps: TaxSettingsDeps,
  input: ChangeTaxSettingsInput,
): Promise<{ id: string; stripeTaxRateId: string }> {
  const store = deps.store ?? defaultStore;

  const note = input.note;
  if (
    !inRange(input.gstRateBps, 5000) ||
    typeof input.pricesIncludeGst !== "boolean" ||
    (input.trialDays !== undefined && !inRange(input.trialDays, 90)) ||
    (input.graceDays !== undefined && !inRange(input.graceDays, 30)) ||
    note.length === 0 ||
    note.length > 200 ||
    !/^[\x20-\x7E]+$/.test(note)
  ) {
    throw new TaxSettingsError("BILLING_INVALID_SETTINGS");
  }

  let trialDays = input.trialDays;
  let graceDays = input.graceDays;
  if (trialDays === undefined || graceDays === undefined) {
    const current = await store.currentSettings(deps.platform);
    if (current === null) {
      throw new TaxSettingsError("BILLING_SETTINGS_MISSING");
    }
    trialDays ??= current.trialDays;
    graceDays ??= current.graceDays;
  }

  const rowId = newId();

  // Security pin 27: createTaxRate MUST happen before insertSettings.
  const taxRate = await deps.stripe.createTaxRate({
    percentage: input.gstRateBps / 100,
    inclusive: input.pricesIncludeGst,
    country: "AU",
    displayName: "GST",
    idempotencyKey: `taxrate:${rowId}`,
  });

  await store.insertSettings(deps.platform, {
    id: rowId,
    gstRateBps: input.gstRateBps,
    pricesIncludeGst: input.pricesIncludeGst,
    trialDays,
    graceDays,
    stripeTaxRateId: taxRate.id,
    note,
  });

  return { id: rowId, stripeTaxRateId: taxRate.id };
}

/** Moves one organisation's subscription to the current settings row's TaxRate. */
export async function applyCurrentTaxRate(
  deps: TaxSettingsDeps,
  input: { readonly organisationId: string },
): Promise<{ stripeTaxRateId: string }> {
  const store = deps.store ?? defaultStore;

  const settings = await store.currentSettings(deps.platform);
  if (settings === null || settings.stripeTaxRateId === null) {
    throw new TaxSettingsError("BILLING_SETTINGS_MISSING");
  }

  const account = await store.readAccount(deps.platform, input.organisationId);
  if (account === null || account.stripeSubscriptionId === null) {
    throw new TaxSettingsError("BILLING_NOT_LINKED");
  }

  await deps.stripe.updateDefaultTaxRate({
    subscriptionId: account.stripeSubscriptionId,
    taxRateId: settings.stripeTaxRateId,
    scheduleId: account.stripeScheduleId,
    idempotencyKey: `taxmove:${account.stripeSubscriptionId}:${settings.id}`,
  });

  await store.setAccountTaxRate(deps.platform, input.organisationId, settings.stripeTaxRateId);

  return { stripeTaxRateId: settings.stripeTaxRateId };
}
