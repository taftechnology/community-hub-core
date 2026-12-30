import { formatReceiptNumber } from "@community-hub/kernel/receipt-number";
import { Alert, Button, Checkbox, Field, Input, Panel, Textarea } from "@community-hub/ui";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { ScreenTitle } from "../screen-title";
import { useBillingStatus } from "../billing-status";
import { useWritesOff } from "../writes-off";
import {
  type AccountStatus,
  call,
  type Fee,
  failureText,
  type GivingSettings,
  isLink,
  isRefresh,
  isSettings,
  redirect,
} from "./api";
import { GivingGate } from "./gate";
import { FreshPrompt, LoadingBlock, LoadProblem } from "./states";
import { useCall } from "./use-call";

const BASE = "/v1/giving/settings";
const TITLE = "Giving settings";

export const WAITING_TEXT = "Waiting for Community Hub to finish set-up";

const CODE_TEXT: Readonly<Record<string, string>> = {
  recovery_session: "Sign in again with your authenticator before you do this.",
  payments_not_ready: "Payments are not ready yet.",
  unavailable: "Payments set-up is not available right now. Try again soon.",
};

export function describeFee(fee: Fee): string {
  if (fee.type === "none") {
    return "No platform fee";
  }
  const gst = fee.gstInclusive ? " (GST included)" : " (plus GST)";
  if (fee.type === "percent") {
    return `${String((fee.percentBasisPoints ?? 0) / 100)}% of each gift${gst}`;
  }
  return `$${((fee.fixedMinor ?? 0) / 100).toFixed(2)} on each gift${gst}`;
}

export function GivingSettingsPage() {
  return (
    <GivingGate title={TITLE} permission="giving.settings">
      {(slug) => <SettingsScreen slug={slug} />}
    </GivingGate>
  );
}

function SettingsScreen({ slug }: { slug: string }) {
  const { state, reload } = useCall(`${BASE}/get`, { communitySlug: slug }, isSettings);
  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle>{TITLE}</ScreenTitle>
      <p className="m-0 text-sm text-muted-foreground">
        How your community takes gifts and what its receipts say
      </p>
      {state.kind === "loading" ? <LoadingBlock label="Loading giving settings" /> : null}
      <LoadProblem
        state={state}
        failedText="Giving settings could not be loaded"
        onRetry={reload}
      />
      {state.kind === "ok" ? (
        <>
          <PaymentsPanel slug={slug} settings={state.data} onChanged={reload} />
          <ReceiptPanel slug={slug} settings={state.data} onSaved={reload} />
        </>
      ) : null}
    </div>
  );
}

function PaymentsPanel({
  slug,
  settings,
  onChanged,
}: {
  slug: string;
  settings: GivingSettings;
  onChanged: () => void;
}) {
  const [status, setStatus] = useState<AccountStatus>(settings.accountStatus);
  const [due, setDue] = useState(settings.requirementsDue);
  const [fee, setFee] = useState<Fee | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState<"onboarding" | "dashboard" | null>(null);
  const [busy, setBusy] = useState(false);
  const refreshed = useRef(false);
  const { writesOff, refused } = useWritesOff();
  const { readiness } = useBillingStatus();

  // The status and the platform fee are read from the provider once when the page opens, so the
  // page does not wait on a webhook. A failed read leaves what the service already knew. The read
  // stores what it finds, so it waits for billing and is not made while nothing may be changed.
  useEffect(() => {
    setStatus(settings.accountStatus);
    setDue(settings.requirementsDue);
    if (
      settings.accountStatus === "not_set_up" ||
      readiness === "loading" ||
      writesOff ||
      refreshed.current
    ) {
      return;
    }
    refreshed.current = true;
    void call(`${BASE}/refresh-status`, { communitySlug: slug }, isRefresh).then((outcome) => {
      if (outcome.kind === "ok") {
        setStatus(outcome.data.accountStatus);
        setDue(outcome.data.requirementsDue);
        if (outcome.data.fee !== null) {
          setFee(outcome.data.fee);
        }
      }
    });
  }, [slug, settings.accountStatus, settings.requirementsDue, readiness, writesOff]);

  async function open(kind: "onboarding" | "dashboard"): Promise<void> {
    setBusy(true);
    setProblem(null);
    const outcome = await call(
      kind === "onboarding" ? `${BASE}/onboarding-link` : `${BASE}/dashboard-link`,
      { communitySlug: slug },
      isLink,
      { noStore: true },
    );
    setBusy(false);
    if (outcome.kind === "ok") {
      if (kind === "onboarding") {
        redirect.to(outcome.data.url);
      } else {
        redirect.open(outcome.data.url);
      }
      return;
    }
    if (outcome.kind === "failed" && outcome.status === 403 && outcome.error === "fresh_required") {
      setAsking(kind);
      return;
    }
    const code = outcome.kind === "failed" ? outcome.error : null;
    setProblem(
      (outcome.kind === "failed" ? refused(outcome) : null) ??
        (code !== null ? CODE_TEXT[code] : undefined) ??
        failureText(outcome, "That did not work. Try again."),
    );
  }

  if (asking !== null) {
    const kind = asking;
    return (
      <FreshPrompt
        reason={
          kind === "onboarding"
            ? "Do this before you change how your community is paid."
            : "Do this before you open your Stripe dashboard."
        }
        onPassed={() => {
          setAsking(null);
          void open(kind);
        }}
        onCancel={() => {
          setAsking(null);
        }}
      />
    );
  }

  const notSetUp = status === "not_set_up";
  const waiting = status === "ready" && !settings.stripeEmailsOff;
  return (
    <Panel title="Payments" level={2}>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      {notSetUp ? <p className="m-0 text-sm text-foreground">Payments are not set up.</p> : null}
      {status === "in_progress" ? (
        <p className="m-0 text-sm text-foreground">
          {due > 0
            ? `Set-up is in progress. Stripe still needs ${String(due)} item${due === 1 ? "" : "s"}.`
            : "Set-up is in progress."}
        </p>
      ) : null}
      {status === "restricted" ? (
        <Alert variant="warning">
          Payments need your attention. Continue set-up so your community can take gifts again.
        </Alert>
      ) : null}
      {status === "ready" && !waiting ? (
        <p className="m-0 text-sm text-foreground">
          Payments are ready. Your community can take gifts.
        </p>
      ) : null}
      {waiting ? <Alert variant="warning">{WAITING_TEXT}</Alert> : null}
      {fee !== null && !notSetUp ? (
        <p className="m-0 text-sm text-foreground">{`Platform fee: ${describeFee(fee)}`}</p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {!writesOff && (notSetUp || status === "in_progress" || status === "restricted") ? (
          <Button type="button" disabled={busy} onClick={() => void open("onboarding")}>
            {notSetUp ? "Set up payments" : "Continue set-up"}
          </Button>
        ) : null}
        {status === "ready" ? (
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void open("dashboard")}
          >
            Open Stripe dashboard
          </Button>
        ) : null}
        {writesOff ? null : (
          <Button type="button" variant="ghost" onClick={onChanged}>
            Refresh
          </Button>
        )}
      </div>
    </Panel>
  );
}

function ReceiptPanel({
  slug,
  settings,
  onSaved,
}: {
  slug: string;
  settings: GivingSettings;
  onSaved: () => void;
}) {
  const [legalName, setLegalName] = useState(settings.legalName ?? "");
  const [abn, setAbn] = useState(settings.abn ?? "");
  const [isDgr, setIsDgr] = useState(settings.isDgr);
  const [prefix, setPrefix] = useState(settings.receiptPrefix);
  const [useDefault, setUseDefault] = useState(settings.useDefaultWording);
  const [wording, setWording] = useState(settings.wording ?? "");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { writesOff, refused } = useWritesOff();

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (writesOff) {
      return;
    }
    const found: Record<string, string> = {};
    const digits = abn.replace(/\s+/g, "");
    if (digits !== "" && !/^\d{11}$/.test(digits)) {
      found.abn = "An ABN is 11 digits.";
    }
    if (!/^[A-Za-z0-9]{1,10}$/.test(prefix)) {
      found.prefix = "Use 1 to 10 letters or numbers.";
    }
    if (!useDefault && wording.trim() === "") {
      found.wording = "Enter your wording, or use the default.";
    }
    setErrors(found);
    if (Object.keys(found).length > 0) {
      return;
    }
    setBusy(true);
    setProblem(null);
    setMessage(null);
    const outcome = await call(
      `${BASE}/save`,
      {
        communitySlug: slug,
        legalName: legalName.trim() === "" ? null : legalName.trim(),
        abn: digits === "" ? null : digits,
        isDgr,
        receiptPrefix: prefix,
        useDefaultWording: useDefault,
        wording: useDefault || wording.trim() === "" ? null : wording.trim(),
      },
      isSettings,
    );
    setBusy(false);
    if (outcome.kind === "ok") {
      setMessage("Receipt details saved.");
      onSaved();
      return;
    }
    setProblem(
      (outcome.kind === "failed" ? refused(outcome) : null) ??
        failureText(outcome, "The details could not be saved. Check them and try again."),
    );
  }

  const shownWording = useDefault
    ? settings.defaultWording
    : wording.trim() === ""
      ? null
      : wording;
  return (
    <Panel title="Receipts" level={2}>
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
      <form className="grid max-w-2xl gap-4" onSubmit={(event) => void submit(event)} noValidate>
        {/* Locked, not hidden, so every setting can still be read. */}
        <fieldset disabled={writesOff} className="contents">
          <Field label="Legal name">
            <Input
              value={legalName}
              onChange={(event) => {
                setLegalName(event.target.value);
              }}
            />
          </Field>
          <Field
            label="ABN"
            {...(errors.abn !== undefined ? { error: errors.abn } : {})}
            help={
              settings.abnMissing
                ? "Without an ABN, receipts are sent without the ABN line."
                : "11 digits."
            }
          >
            <Input
              inputMode="numeric"
              value={abn}
              onChange={(event) => {
                setAbn(event.target.value);
              }}
            />
          </Field>
          <Checkbox
            label="We are a deductible gift recipient (DGR)"
            checked={isDgr}
            onChange={(event) => {
              setIsDgr(event.target.checked);
            }}
          />
          <Field
            label="Receipt number prefix"
            {...(errors.prefix !== undefined ? { error: errors.prefix } : {})}
          >
            <Input
              value={prefix}
              maxLength={10}
              onChange={(event) => {
                setPrefix(event.target.value);
              }}
            />
          </Field>
          <Checkbox
            label="Use the Community Hub wording"
            checked={useDefault}
            onChange={(event) => {
              setUseDefault(event.target.checked);
            }}
          />
          {useDefault ? (
            <p className="m-0 text-sm text-muted-foreground">
              {settings.defaultWording ?? "Community Hub has not set the default wording yet."}
            </p>
          ) : (
            <Field
              label="Your wording"
              {...(errors.wording !== undefined ? { error: errors.wording } : {})}
            >
              <Textarea
                value={wording}
                onChange={(event) => {
                  setWording(event.target.value);
                }}
              />
            </Field>
          )}
        </fieldset>
        {writesOff ? null : (
          <Button className="justify-self-start" type="submit" disabled={busy}>
            Save receipt details
          </Button>
        )}
      </form>
      <section
        aria-label="Receipt preview"
        className="grid gap-1 rounded-md border border-border p-4 text-sm"
      >
        <h3 className="m-0 text-base font-semibold">Receipt preview</h3>
        <p className="m-0">{`Receipt ${formatReceiptNumber(prefix === "" ? "R" : prefix, 1)}`}</p>
        <p className="m-0">{legalName.trim() === "" ? "Your community" : legalName.trim()}</p>
        {abn.trim() !== "" ? <p className="m-0">{`ABN ${abn.trim()}`}</p> : null}
        <p className="m-0">Gift: $50.00</p>
        {isDgr ? <p className="m-0">This gift is tax deductible.</p> : null}
        {shownWording !== null ? <p className="m-0">{shownWording}</p> : null}
      </section>
    </Panel>
  );
}
