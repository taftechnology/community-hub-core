import { useState } from "react";
import type { OpsBillingOrganisationDetailResponse } from "@community-hub/contracts/ops-billing";
import { Field, Input, Select } from "@community-hub/ui";

import { amountInWords, formatAud, planAmountText, type GstBasis } from "./amount-words.js";
import { BillingDialog } from "./billing-write.js";
import { formatDate } from "./dates.js";
import {
  PRICE_PLAN_NAMES,
  SETUP_FEE_AMOUNT_LABEL,
  SETUP_FEE_DIALOG_DESCRIPTION,
  SETUP_FEE_DIALOG_TITLE,
  SETUP_FEE_MODE_LABEL,
  SETUP_FEE_MODE_OPTIONS,
  SETUP_FEE_REVIEW_TITLE,
  setupFeeReviewText,
  SPECIAL_AMOUNT_HINT,
  SPECIAL_AMOUNT_OFF_LABEL,
  SPECIAL_CUSTOM_LABEL,
  SPECIAL_DATE_HINT,
  SPECIAL_DATE_LABEL,
  SPECIAL_DIALOG_DESCRIPTION,
  SPECIAL_DIALOG_TITLE,
  SPECIAL_DURATION_LABEL,
  SPECIAL_DURATION_OPTIONS,
  SPECIAL_KIND_LABEL,
  SPECIAL_KIND_OPTIONS,
  SPECIAL_LABEL_HINT,
  SPECIAL_LABEL_LABEL,
  SPECIAL_MONTHS_HINT,
  SPECIAL_MONTHS_LABEL,
  SPECIAL_PERCENT_HINT,
  SPECIAL_PERCENT_LABEL,
  SPECIAL_PLAN_CHOOSE,
  SPECIAL_PLAN_LABEL,
  SPECIAL_PLAN_REQUIRED,
  specialPlanPrice,
  specialPlanReview,
  specialPlanUnpriced,
  SPECIAL_REASON_LABEL,
  SPECIAL_REASON_OPTIONS,
  SPECIAL_REVIEW_TITLE,
  SPECIAL_STARTS_LABEL,
  SPECIAL_STARTS_OPTIONS,
  specialReviewLines,
} from "./messages.js";
import {
  checkSetupFeeForm,
  checkSpecialForm,
  EMPTY_SPECIAL_FORM,
  sydneyToday,
  type SetupFeeForm,
  type SpecialBodyFields,
  type SpecialCheck,
  type SpecialForm,
} from "./special-pricing-form.js";

const options = (words: Record<string, string>) =>
  Object.entries(words).map(([value, label]) => (
    <option key={value} value={value}>
      {label}
    </option>
  ));

type PlanChoice = OpsBillingOrganisationDetailResponse["planChoices"][number];

export type SpecialPricingDialogProps = {
  // One community's current list price on the client's plan, in cents. Null when they have no plan.
  listPriceMinor: number | null;
  // The plans to ask between, when the client has no plan. Empty when they have one.
  planChoices: PlanChoice[];
  basis: GstBasis | undefined;
  pending: boolean;
  onConfirm: (
    fields: SpecialBodyFields & { planKey?: PlanChoice["planKey"] },
    ticketReference: string,
  ) => void;
  onCancel: () => void;
  // Today in Sydney, for the start-date window. Tests pass a fixed day.
  today?: string;
};

// The Set special pricing dialog (spec "Set special pricing"): the fields, then a second step that
// repeats the price in words, then the ticket and the passkey. Mount it only while it is open.
export function SpecialPricingDialog({
  listPriceMinor,
  planChoices,
  basis,
  pending,
  onConfirm,
  onCancel,
  today = sydneyToday(),
}: SpecialPricingDialogProps) {
  const [form, setForm] = useState<SpecialForm>(EMPTY_SPECIAL_FORM);
  const set = <K extends keyof SpecialForm>(key: K, value: SpecialForm[K]) =>
    setForm((current) => ({ ...current, [key]: value }));

  const [planKey, setPlanKey] = useState("");
  const asksPlan = planChoices.length > 0;
  const chosen = planChoices.find((choice) => choice.planKey === planKey);
  const listPrice = asksPlan ? (chosen?.listPriceMinor ?? null) : listPriceMinor;
  const planName = chosen === undefined ? "" : PRICE_PLAN_NAMES[chosen.planKey];
  const planPrice =
    chosen === undefined || listPrice === null
      ? undefined
      : planAmountText(chosen.planKey, listPrice, basis);

  const check = (): SpecialCheck =>
    listPrice === null
      ? { ok: false, message: SPECIAL_PLAN_REQUIRED }
      : checkSpecialForm(form, { listPriceMinor: listPrice, today });

  const review = () => {
    const checked = check();
    if (!checked.ok) {
      return null;
    }
    const f = checked.fields;
    const cents = f.amountMinor;
    let what: string;
    if (f.kind === "percent_off") {
      what = `${f.percentOff} percent off each community's monthly price`;
    } else if (f.kind === "amount_off") {
      what = `${formatAud(cents!)} off each month`;
    } else {
      what = `A price of ${formatAud(cents!)} for each community each month`;
    }
    const how =
      f.duration === "once"
        ? "for the first invoice only"
        : f.duration === "months"
          ? `for ${f.durationMonths} months`
          : "with no end date";
    let when = "from the next invoice";
    if (f.startsOn !== null) {
      const date = formatDate(f.startsOn, f.startsOn);
      // A discount starts with a bill; a custom price starts on the date (ADR 0036).
      when =
        f.kind === "custom_price" ? `from ${date}` : `from the first paid bill on or after ${date}`;
    }
    const lines = specialReviewLines({
      what,
      words: cents === null ? undefined : amountInWords(cents),
      how,
      when,
      label: f.invoiceLabel,
      emailed: f.duration !== "forever",
    });
    return (
      <div className="grid gap-2">
        <p className="m-0 text-sm font-semibold text-foreground">{lines.headline}</p>
        {lines.words !== undefined && <p className="m-0 text-sm text-foreground">{lines.words}</p>}
        {planPrice !== undefined && (
          <p className="m-0 text-sm text-foreground">{specialPlanReview(planName!, planPrice)}</p>
        )}
        {lines.detail.map((line) => (
          <p key={line} className="m-0 text-sm text-foreground">
            {line}
          </p>
        ))}
      </div>
    );
  };

  return (
    <BillingDialog
      title={SPECIAL_DIALOG_TITLE}
      description={SPECIAL_DIALOG_DESCRIPTION}
      reviewTitle={SPECIAL_REVIEW_TITLE}
      pending={pending}
      validate={() => {
        const checked = check();
        return checked.ok ? undefined : checked.message;
      }}
      review={review}
      onConfirm={(ticket) => {
        const checked = check();
        if (checked.ok) {
          onConfirm(
            chosen === undefined ? checked.fields : { ...checked.fields, planKey: chosen.planKey },
            ticket,
          );
        }
      }}
      onCancel={onCancel}
    >
      {asksPlan && (
        <Field
          label={SPECIAL_PLAN_LABEL}
          {...(planPrice === undefined ? {} : { help: specialPlanPrice(planPrice) })}
        >
          <Select value={planKey} disabled={pending} onChange={(e) => setPlanKey(e.target.value)}>
            <option value="">{SPECIAL_PLAN_CHOOSE}</option>
            {planChoices.map((choice) => {
              const name = PRICE_PLAN_NAMES[choice.planKey]!;
              return (
                <option
                  key={choice.planKey}
                  value={choice.planKey}
                  disabled={choice.listPriceMinor === null}
                >
                  {choice.listPriceMinor === null ? specialPlanUnpriced(name) : name}
                </option>
              );
            })}
          </Select>
        </Field>
      )}
      <Field label={SPECIAL_KIND_LABEL}>
        <Select
          value={form.kind}
          disabled={pending}
          onChange={(e) => set("kind", e.target.value as SpecialForm["kind"])}
        >
          {options(SPECIAL_KIND_OPTIONS)}
        </Select>
      </Field>
      {form.kind === "percent_off" ? (
        <Field label={SPECIAL_PERCENT_LABEL} help={SPECIAL_PERCENT_HINT}>
          <Input
            type="text"
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            value={form.percent}
            disabled={pending}
            onChange={(e) => set("percent", e.target.value)}
          />
        </Field>
      ) : (
        <Field
          label={form.kind === "amount_off" ? SPECIAL_AMOUNT_OFF_LABEL : SPECIAL_CUSTOM_LABEL}
          help={SPECIAL_AMOUNT_HINT}
        >
          <Input
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            value={form.amount}
            disabled={pending}
            onChange={(e) => set("amount", e.target.value)}
          />
        </Field>
      )}
      <Field label={SPECIAL_DURATION_LABEL}>
        <Select
          value={form.duration}
          disabled={pending}
          onChange={(e) => set("duration", e.target.value as SpecialForm["duration"])}
        >
          {options(SPECIAL_DURATION_OPTIONS)}
        </Select>
      </Field>
      {form.duration === "months" && (
        <Field label={SPECIAL_MONTHS_LABEL} help={SPECIAL_MONTHS_HINT}>
          <Input
            type="text"
            inputMode="numeric"
            autoComplete="off"
            spellCheck={false}
            value={form.months}
            disabled={pending}
            onChange={(e) => set("months", e.target.value)}
          />
        </Field>
      )}
      <Field label={SPECIAL_STARTS_LABEL}>
        <Select
          value={form.starts}
          disabled={pending}
          onChange={(e) => set("starts", e.target.value as SpecialForm["starts"])}
        >
          {options(SPECIAL_STARTS_OPTIONS)}
        </Select>
      </Field>
      {form.starts === "on_date" && (
        <Field label={SPECIAL_DATE_LABEL} help={SPECIAL_DATE_HINT}>
          <Input
            type="date"
            value={form.startsOn}
            disabled={pending}
            onChange={(e) => set("startsOn", e.target.value)}
          />
        </Field>
      )}
      <Field label={SPECIAL_REASON_LABEL}>
        <Select
          value={form.reason}
          disabled={pending}
          onChange={(e) => set("reason", e.target.value)}
        >
          {options(SPECIAL_REASON_OPTIONS)}
        </Select>
      </Field>
      <Field label={SPECIAL_LABEL_LABEL} help={SPECIAL_LABEL_HINT}>
        <Input
          type="text"
          autoComplete="off"
          spellCheck={false}
          maxLength={60}
          value={form.label}
          disabled={pending}
          onChange={(e) => set("label", e.target.value)}
        />
      </Field>
    </BillingDialog>
  );
}

export type SetupFeeDialogProps = {
  listFeeMinor: number;
  pending: boolean;
  onConfirm: (
    fields: { mode: SetupFeeForm["mode"]; amountMinor: number | null; reason: string | null },
    ticketReference: string,
  ) => void;
  onCancel: () => void;
};

// The setup fee override: waive it, reduce it, or go back to the list fee.
export function SetupFeeDialog({
  listFeeMinor,
  pending,
  onConfirm,
  onCancel,
}: SetupFeeDialogProps) {
  const [form, setForm] = useState<SetupFeeForm>({ mode: "waive", amount: "", reason: "partner" });
  const check = () => checkSetupFeeForm(form, listFeeMinor);
  return (
    <BillingDialog
      title={SETUP_FEE_DIALOG_TITLE}
      description={SETUP_FEE_DIALOG_DESCRIPTION}
      reviewTitle={SETUP_FEE_REVIEW_TITLE}
      pending={pending}
      validate={() => {
        const checked = check();
        return checked.ok ? undefined : checked.message;
      }}
      review={() => {
        const checked = check();
        if (!checked.ok) {
          return null;
        }
        const cents = checked.fields.amountMinor ?? undefined;
        const text = setupFeeReviewText(
          checked.fields.mode,
          cents,
          cents === undefined ? undefined : amountInWords(cents),
        );
        return (
          <div className="grid gap-2">
            <p className="m-0 text-sm font-semibold text-foreground">{text.headline}</p>
            {text.words !== undefined && (
              <p className="m-0 text-sm text-foreground">{text.words}</p>
            )}
          </div>
        );
      }}
      onConfirm={(ticket) => {
        const checked = check();
        if (checked.ok) {
          onConfirm(checked.fields, ticket);
        }
      }}
      onCancel={onCancel}
    >
      <Field label={SETUP_FEE_MODE_LABEL}>
        <Select
          value={form.mode}
          disabled={pending}
          onChange={(e) => setForm({ ...form, mode: e.target.value as SetupFeeForm["mode"] })}
        >
          {options(SETUP_FEE_MODE_OPTIONS)}
        </Select>
      </Field>
      {form.mode === "reduce" && (
        <Field label={SETUP_FEE_AMOUNT_LABEL} help={SPECIAL_AMOUNT_HINT}>
          <Input
            type="text"
            inputMode="decimal"
            autoComplete="off"
            spellCheck={false}
            value={form.amount}
            disabled={pending}
            onChange={(e) => setForm({ ...form, amount: e.target.value })}
          />
        </Field>
      )}
      {form.mode !== "clear" && (
        <Field label={SPECIAL_REASON_LABEL}>
          <Select
            value={form.reason}
            disabled={pending}
            onChange={(e) => setForm({ ...form, reason: e.target.value })}
          >
            {options(SPECIAL_REASON_OPTIONS)}
          </Select>
        </Field>
      )}
    </BillingDialog>
  );
}
