import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  Field,
  Input,
  Panel,
  RadioCards,
  Select,
} from "@community-hub/ui";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useBlocker } from "react-router";

import { type ChosenContact, ContactChooser } from "../membership-contact";
import { useWritesOff } from "../writes-off";
import {
  call,
  failureText,
  formatMoney,
  formatPlainDay,
  GIVING_MESSAGES,
  givingToday,
  isAddedGift,
  isCampaignList,
  oldestGiftDay,
  type Outcome,
  parseMoney,
} from "./api";
import { LegalNameNotice } from "./legal-name";
import { LoadingBlock } from "./states";

// A cash, cheque or bank transfer gift (spec 2026-12-31-gifts-by-hand, "Adding a gift"). The form
// makes one id when it opens or is emptied and sends the same one again on a retry, so one gift is
// recorded however often Save is pressed. What is typed is held in this component and nowhere else.

const MIN_CENTS = 100;
const MAX_CENTS = 10_000_000;
const MAX_CAMPAIGN_PAGES = 40;
const EMAIL = /^[^\s@,;<>"]+@[^\s@,;<>"]+$/;

export const CHILD_HELP = "If a child gave it, enter the parent or choose No name.";
const DUPLICATE_QUESTION = "This looks like a gift you already have. Add it anyway?";
const ID_CONFLICT_TEXT =
  "This form was already saved with different details. Check the list before you save it again.";

const CODE_TEXT: Readonly<Record<string, string>> = {
  campaign_gone: "That campaign has been deleted. Choose another.",
  contact_gone: "That contact can't be chosen. They may have been deleted. Choose another.",
  date_out_of_range: "The date can't be in the future or more than 7 years ago.",
  daily_limit: "300 gifts have been added by hand today, which is the most. Add the rest tomorrow.",
  id_conflict: ID_CONFLICT_TEXT,
};

type Kind = "contact" | "other" | "none";
type Errors = Partial<
  Record<"campaign" | "amount" | "method" | "date" | "contact" | "name" | "email", string>
>;
type Saved = { line: string; legalNameMissing: boolean };

function problemText(outcome: Exclude<Outcome<unknown>, { kind: "ok" }>): string {
  if (outcome.kind === "unavailable") {
    return `${GIVING_MESSAGES.offline} Press Save gift again. It won't be added twice.`;
  }
  const known = outcome.error === null ? undefined : CODE_TEXT[outcome.error];
  if (known !== undefined) {
    return known;
  }
  if (outcome.status === 400) {
    return "Check the name, email and amount, then save again.";
  }
  return failureText(
    outcome,
    "The gift could not be saved. Press Save gift again. It won't be added twice.",
  );
}

interface Campaign {
  readonly id: string;
  readonly title: string;
}

// Every campaign that is not deleted, ended ones too, a page at a time.
function useCampaigns(slug: string) {
  const [items, setItems] = useState<readonly Campaign[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let current = true;
    setFailed(false);
    void (async () => {
      const all: Campaign[] = [];
      for (let page = 1; page <= MAX_CAMPAIGN_PAGES; page += 1) {
        const outcome = await call(
          "/v1/giving/campaigns/list",
          { communitySlug: slug, page },
          isCampaignList,
        );
        if (!current) {
          return;
        }
        if (outcome.kind !== "ok") {
          setFailed(true);
          return;
        }
        all.push(...outcome.data.campaigns);
        if (outcome.data.campaigns.length === 0 || all.length >= outcome.data.total) {
          break;
        }
      }
      setItems(all);
    })();
    return () => {
      current = false;
    };
  }, [slug, tick]);
  return {
    items,
    failed,
    reload: () => {
      setTick((value) => value + 1);
    },
  };
}

export function AddGift({
  slug,
  mayChooseContact,
  onBack,
}: {
  slug: string;
  mayChooseContact: boolean;
  onBack: () => void;
}) {
  const { writesOff, refused } = useWritesOff();
  const campaigns = useCampaigns(slug);
  const firstKind: Kind = mayChooseContact ? "contact" : "other";
  const [today] = useState(givingToday);
  const [giftId, setGiftId] = useState(() => crypto.randomUUID());
  const [campaignId, setCampaignId] = useState("");
  const [amount, setAmount] = useState("");
  const [method, setMethod] = useState("");
  const [receivedOn, setReceivedOn] = useState(today);
  const [kind, setKind] = useState<Kind>(firstKind);
  const [contact, setContact] = useState<ChosenContact | null>(null);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [anonymous, setAnonymous] = useState(false);
  const [note, setNote] = useState("");
  const [emailReceipt, setEmailReceipt] = useState(true);
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [saving, setSaving] = useState(false);
  const [duplicate, setDuplicate] = useState<Record<string, unknown> | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [count, setCount] = useState(0);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const heading = useRef<HTMLHeadingElement>(null);
  const campaignInput = useRef<HTMLSelectElement>(null);
  const amountInput = useRef<HTMLInputElement>(null);
  const methodInput = useRef<HTMLSelectElement>(null);
  const dateInput = useRef<HTMLInputElement>(null);
  const contactGroup = useRef<HTMLDivElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const emailInput = useRef<HTMLInputElement>(null);

  const dirty =
    amount !== "" || name !== "" || email !== "" || note !== "" || anonymous || contact !== null;
  const blocker = useBlocker(dirty);

  useEffect(() => {
    alive.current = true;
    heading.current?.focus();
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!dirty) {
      return;
    }
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      window.removeEventListener("beforeunload", warn);
    };
  }, [dirty]);

  // After a save, ready for the next envelope.
  useEffect(() => {
    if (count > 0) {
      amountInput.current?.focus();
    }
  }, [count]);

  const hasEmail =
    kind === "contact" ? contact?.hint !== undefined : kind === "other" && email.trim() !== "";

  function check(): { errors: Errors; cents: number | null } {
    const found: Errors = {};
    const cents = parseMoney(amount);
    if (campaignId === "") {
      found.campaign = "Choose a campaign.";
    }
    if (cents === null) {
      found.amount = "Enter an amount like 25 or 25.50.";
    } else if (cents < MIN_CENTS || cents > MAX_CENTS) {
      found.amount = "Enter an amount from $1 to $100,000.";
    }
    if (method === "") {
      found.method = "Choose how it was paid.";
    }
    if (receivedOn === "") {
      found.date = "Enter the date received.";
    } else if (receivedOn > today) {
      found.date = "The date can't be in the future.";
    } else if (receivedOn < oldestGiftDay(today)) {
      found.date = "The date can't be more than 7 years ago.";
    }
    if (kind === "contact" && contact === null) {
      found.contact = "Choose a contact.";
    }
    if (kind === "other") {
      if (name.trim() === "") {
        found.name = "Enter the name.";
      }
      if (email.trim() !== "" && !EMAIL.test(email.trim())) {
        found.email = "Enter a whole email address, or leave it empty.";
      }
    }
    return { errors: found, cents };
  }

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (inFlight.current || writesOff) {
      return;
    }
    const { errors: found, cents } = check();
    setErrors(found);
    setProblem(null);
    setConflict(false);
    const first = (
      [
        [found.campaign, campaignInput],
        [found.amount, amountInput],
        [found.method, methodInput],
        [found.date, dateInput],
        [found.contact, contactGroup],
        [found.name, nameInput],
        [found.email, emailInput],
      ] as const
    ).find(([error]) => error !== undefined);
    if (first !== undefined) {
      first[1].current?.focus();
      return;
    }
    void send(giftBody(giftId, cents as number));
  }

  function giftBody(id: string, cents: number): Record<string, unknown> {
    return {
      communitySlug: slug,
      id,
      campaignId,
      amountCents: cents,
      method,
      receivedOn,
      donor:
        kind === "contact"
          ? { kind, personId: (contact as ChosenContact).id }
          : kind === "other"
            ? { kind, name: name.trim(), email: email.trim() === "" ? null : email.trim() }
            : { kind },
      anonymous: kind !== "none" && anonymous,
      note: note.trim() === "" ? null : note.trim(),
      emailReceipt: hasEmail && emailReceipt,
      confirmDuplicate: false,
    };
  }

  function donorWords(): string {
    if (kind === "none") {
      return "with no name";
    }
    return `from ${kind === "contact" ? (contact as ChosenContact).label : name.trim()}`;
  }

  async function send(body: Record<string, unknown>): Promise<void> {
    inFlight.current = true;
    setSaving(true);
    setSaved(null);
    const who = donorWords();
    const outcome = await call("/v1/giving/donations/add", body, isAddedGift);
    inFlight.current = false;
    if (!alive.current) {
      return;
    }
    setSaving(false);
    if (outcome.kind !== "ok") {
      const error = outcome.kind === "failed" ? outcome.error : null;
      if (error === "likely_duplicate") {
        setDuplicate(body);
        return;
      }
      setConflict(error === "id_conflict");
      if (error === "campaign_gone") {
        setCampaignId("");
        campaigns.reload();
      }
      if (error === "contact_gone") {
        setContact(null);
      }
      setProblem((outcome.kind === "failed" ? refused(outcome) : null) ?? problemText(outcome));
      return;
    }
    const { receipt, legalNameMissing } = outcome.data;
    const receiptWords =
      receipt === null
        ? "No receipt is made for it."
        : receipt.status === "sent"
          ? `Receipt ${receipt.number} was emailed to them.`
          : receipt.status === "failed"
            ? `Receipt ${receipt.number} could not be emailed.`
            : `Receipt ${receipt.number} has not been sent.`;
    setSaved({
      line: `Saved ${formatMoney(body.amountCents as number)} ${who}. ${receiptWords}`,
      legalNameMissing,
    });
    setGiftId(crypto.randomUUID());
    setAmount("");
    setKind(firstKind);
    setContact(null);
    setName("");
    setEmail("");
    setAnonymous(false);
    setNote("");
    setEmailReceipt(true);
    setErrors({});
    setCount((value) => value + 1);
  }

  function saveAsNew(): void {
    const { errors: found, cents } = check();
    setErrors(found);
    if (Object.keys(found).length > 0 || inFlight.current || writesOff) {
      return;
    }
    const id = crypto.randomUUID();
    setGiftId(id);
    setConflict(false);
    setProblem(null);
    void send(giftBody(id, cents as number));
  }

  const asked = leaving || blocker.state === "blocked";

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            if (dirty) {
              setLeaving(true);
            } else {
              onBack();
            }
          }}
        >
          Back to donations
        </Button>
      </div>
      <div
        role="status"
        aria-live="polite"
        className="text-sm font-medium text-primary-ink [overflow-wrap:anywhere]"
      >
        {saved?.line}
      </div>
      {saved?.legalNameMissing === true ? <LegalNameNotice /> : null}
      <Panel title="Add gift" level={2} headingRef={heading} headingTabIndex={-1}>
        {campaigns.failed ? (
          <div className="flex flex-col items-start gap-3">
            <Alert variant="warning">Campaigns could not be loaded</Alert>
            <Button type="button" variant="outline" onClick={campaigns.reload}>
              Retry
            </Button>
          </div>
        ) : null}
        {campaigns.items === null && !campaigns.failed ? (
          <LoadingBlock label="Loading campaigns" />
        ) : null}
        {campaigns.items?.length === 0 ? (
          <p className="m-0 text-sm text-foreground">
            A gift goes to a campaign. Create a campaign first.
          </p>
        ) : null}
        <form className="grid min-w-0 gap-4" noValidate onSubmit={submit}>
          <Field label="Campaign" error={errors.campaign ?? ""}>
            <Select
              ref={campaignInput}
              className="w-full min-w-0"
              value={campaignId}
              onChange={(event) => {
                setCampaignId(event.target.value);
              }}
            >
              <option value="">Choose a campaign</option>
              {(campaigns.items ?? []).map((campaign) => (
                <option key={campaign.id} value={campaign.id}>
                  {campaign.title}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Amount" help="In dollars, from $1 to $100,000." error={errors.amount ?? ""}>
            <Input
              ref={amountInput}
              inputMode="decimal"
              autoComplete="off"
              value={amount}
              onChange={(event) => {
                setAmount(event.target.value);
              }}
            />
          </Field>
          <Field label="Method" error={errors.method ?? ""}>
            <Select
              ref={methodInput}
              value={method}
              onChange={(event) => {
                setMethod(event.target.value);
              }}
            >
              <option value="">Choose a method</option>
              <option value="cash">Cash</option>
              <option value="cheque">Cheque</option>
              <option value="bank">Bank transfer</option>
            </Select>
          </Field>
          <Field label="Date received" error={errors.date ?? ""}>
            <Input
              ref={dateInput}
              type="date"
              min={oldestGiftDay(today)}
              max={today}
              value={receivedOn}
              onChange={(event) => {
                setReceivedOn(event.target.value);
              }}
            />
          </Field>
          <div className="grid min-w-0 gap-1">
            <RadioCards
              legend="Donor"
              name="gift-donor"
              value={kind}
              onChange={(value) => {
                setKind(value as Kind);
                setErrors((previous) => ({
                  ...previous,
                  contact: "",
                  name: "",
                  email: "",
                }));
              }}
              options={[
                ...(mayChooseContact ? [{ value: "contact", label: "A contact" }] : []),
                { value: "other", label: "Someone else" },
                { value: "none", label: "No name" },
              ]}
            />
            <p className="m-0 text-[13px] leading-[18px] text-muted-foreground">{CHILD_HELP}</p>
          </div>
          {kind === "contact" ? (
            <div ref={contactGroup} tabIndex={-1} className="grid min-w-0 gap-1">
              {/* A new form searches afresh. */}
              <ContactChooser key={count} slug={slug} chosen={contact} onChoose={setContact} />
              {errors.contact ? (
                <p role="alert" className="m-0 text-sm text-destructive-ink">
                  {errors.contact}
                </p>
              ) : null}
            </div>
          ) : null}
          {kind === "other" ? (
            <>
              <Field label="Name" error={errors.name || ""}>
                <Input
                  ref={nameInput}
                  autoComplete="off"
                  maxLength={200}
                  value={name}
                  onChange={(event) => {
                    setName(event.target.value);
                  }}
                />
              </Field>
              <Field label="Email" help="Optional." error={errors.email || ""}>
                <Input
                  ref={emailInput}
                  type="email"
                  autoComplete="off"
                  maxLength={254}
                  value={email}
                  onChange={(event) => {
                    setEmail(event.target.value);
                  }}
                />
              </Field>
            </>
          ) : null}
          {kind !== "none" ? (
            <div className="grid gap-1">
              <div>
                <Checkbox
                  label="Anonymous"
                  checked={anonymous}
                  onChange={(event) => {
                    setAnonymous(event.target.checked);
                  }}
                />
              </div>
              <p className="m-0 text-[13px] leading-[18px] text-muted-foreground">
                Lists say Anonymous. The receipt still has the name.
              </p>
            </div>
          ) : null}
          <Field label="Note" help="Optional. For a cheque or envelope number.">
            <Input
              autoComplete="off"
              maxLength={200}
              value={note}
              onChange={(event) => {
                setNote(event.target.value);
              }}
            />
          </Field>
          {hasEmail ? (
            <div>
              <Checkbox
                label="Email receipt"
                checked={emailReceipt}
                onChange={(event) => {
                  setEmailReceipt(event.target.checked);
                }}
              />
            </div>
          ) : null}
          {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
          <div className="flex flex-wrap gap-2">
            {writesOff ? null : (
              <Button type="submit" disabled={saving} focusableWhenDisabled>
                Save gift
              </Button>
            )}
            {conflict && !writesOff ? (
              <Button type="button" variant="outline" onClick={saveAsNew}>
                Save as a new gift
              </Button>
            ) : null}
          </div>
        </form>
      </Panel>
      <ConfirmDialog
        open={duplicate !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDuplicate(null);
          }
        }}
        title={DUPLICATE_QUESTION}
        description={
          duplicate === null
            ? ""
            : `${formatMoney(duplicate.amountCents as number)} ${donorWords()}, received ${formatPlainDay(duplicate.receivedOn as string)}.`
        }
        confirmLabel="Add it anyway"
        cancelLabel="Cancel"
        onConfirm={() => {
          const body = duplicate;
          setDuplicate(null);
          if (body !== null && !writesOff) {
            void send({ ...body, confirmDuplicate: true });
          }
        }}
      />
      <ConfirmDialog
        open={asked}
        onOpenChange={(open) => {
          if (!open) {
            setLeaving(false);
            blocker.reset?.();
          }
        }}
        title="Leave without saving?"
        description="The gift you have not saved will be lost."
        confirmLabel="Leave"
        cancelLabel="Stay"
        tone="danger"
        onConfirm={() => {
          if (blocker.state === "blocked") {
            blocker.proceed();
          }
          setLeaving(false);
          onBack();
        }}
      />
    </div>
  );
}
