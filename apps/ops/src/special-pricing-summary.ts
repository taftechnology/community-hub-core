import type { OpsPriceMoveView, OpsSpecialPriceView } from "@community-hub/contracts/ops-billing";

import { formatAud, planAmountText, type GstBasis } from "./amount-words.js";
import { formatDate } from "./dates.js";
import { MOVE_STATE_WORDS, SPECIAL_REASON_OPTIONS, SPECIAL_STATE_WORDS } from "./messages.js";

export const OPEN_SPECIAL_STATES = ["waiting", "scheduled", "active", "ending"];
export const OPEN_MOVE_STATES = ["queued", "noticing", "noticed", "scheduled"];

/**
 * "20 percent off" or "AUD 50.00 off each month" or "A price of AUD 150.00 for each community a
 * month". An amount off comes off the bill once; a custom price is for each community.
 */
export function specialWhat(view: OpsSpecialPriceView): string {
  if (view.kind === "percent_off") {
    return `${view.percentOff} percent off`;
  }
  const amount = formatAud(view.amountMinor ?? 0);
  return view.kind === "amount_off"
    ? `${amount} off each month`
    : `A price of ${amount} for each community a month`;
}

export function specialDuration(view: OpsSpecialPriceView): string {
  if (view.duration === "once") {
    return "for the first invoice only";
  }
  if (view.duration === "months") {
    return `for ${view.durationMonths} months`;
  }
  return "with no end date";
}

/** The lines of the Special pricing row, one string each. */
export function specialLines(view: OpsSpecialPriceView, basis: GstBasis | undefined): string[] {
  const lines = [
    `${SPECIAL_STATE_WORDS[view.state] ?? view.state}: ${specialWhat(view)}, ${specialDuration(view)}.`,
  ];
  if (view.starts === "on_date" && view.startsOn !== null) {
    const date = formatDate(view.startsOn, view.startsOn);
    // A discount starts with a bill; a custom price starts on the date (ADR 0036).
    lines.push(
      view.kind === "custom_price"
        ? `Starts ${date}.`
        : `Starts with the first paid bill on or after ${date}.`,
    );
  }
  if (view.endsOn !== null) {
    lines.push(`Ends ${formatDate(view.endsOn, view.endsOn)}.`);
  }
  lines.push(
    `Reason: ${SPECIAL_REASON_OPTIONS[view.reason] ?? view.reason}. Invoice name: ${view.invoiceLabel}.`,
  );
  if (view.monthlyTotalMinor !== null) {
    lines.push(`The client pays ${planAmountText("plan", view.monthlyTotalMinor, basis)}.`);
  }
  return lines;
}

export function moveLines(view: OpsPriceMoveView, basis: GstBasis | undefined): string[] {
  const lines = [
    `${MOVE_STATE_WORDS[view.state] ?? view.state}: ${planAmountText(view.planKey, view.fromAmountMinor, basis)} to ${planAmountText(view.planKey, view.toAmountMinor, basis)}.`,
  ];
  if (view.startsOn !== null) {
    lines.push(`The new price starts ${formatDate(view.startsOn, view.startsOn)}.`);
  }
  return lines;
}
