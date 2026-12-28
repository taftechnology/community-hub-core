import { Alert, Button, Checkbox, Dialog, Field, Input, Select, Textarea } from "@community-hub/ui";
import { type FormEvent, type RefObject, useEffect, useId, useRef, useState } from "react";

import {
  centsToInput,
  createPlan,
  listPlans,
  MAX_PRICE_CENTS,
  MESSAGES,
  parseMoney,
  type Plan,
  type PlanType,
  updatePlan,
} from "./membership-api";
import { useMembershipWrites } from "./membership-writes";

// Add and Edit a plan. What is typed stays when a save is refused.

const TEXT = {
  failed: "The plan could not be saved. Try again.",
  loadFailed: "Couldn't load the plan. Try again.",
  loaded: "The newer version is loaded. What you changed is still here. Check it, then save.",
  name: "Enter a name.",
  nameContact: "A plan name can't hold an email address, a web address or a long number.",
  price: "Enter a price in dollars, such as 120 or 120.50.",
  priceMax: "The price can be A$100,000 at most.",
  month: "Choose the month the year starts in.",
  featureCount: "A plan holds up to 20 features.",
  featureLength: "Each feature can be up to 120 characters.",
  partYear:
    "New members pay only for the months left in the year, so on a plan of A$120 whose year starts in July, someone who joins in October pays A$90 and their term ends on 30 June.",
  features: "One on each line, up to 20.",
  nameHelp: "Members and the public see it.",
} as const;

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

interface Draft {
  readonly name: string;
  readonly type: PlanType;
  readonly price: string;
  readonly partYear: boolean;
  readonly month: string;
  readonly description: string;
  readonly features: string;
  readonly status: Plan["status"];
}

type Errors = Partial<Record<"name" | "price" | "month" | "features", string>>;

const draftOf = (plan: Plan | null): Draft => ({
  name: plan?.name ?? "",
  type: plan?.type ?? "annual",
  price: plan === null ? "" : centsToInput(plan.priceCents),
  partYear: plan?.partYearPrice ?? false,
  month: plan?.termStartMonth == null ? "" : String(plan.termStartMonth),
  description: plan?.description ?? "",
  features: plan?.features.join("\n") ?? "",
  status: plan?.status ?? "draft",
});

/** The newer values, but for each field the person changed, what they typed. */
function merge(typed: Draft, old: Draft, newer: Draft): Draft {
  const merged: Record<string, unknown> = { ...newer };
  for (const key of Object.keys(typed) as (keyof Draft)[]) {
    if (typed[key] !== old[key]) {
      merged[key] = typed[key];
    }
  }
  return merged as unknown as Draft;
}

/** As the server's rule: the name goes to the payment page. */
function holdsContactDetail(name: string): boolean {
  const text = name.normalize("NFKC");
  return (
    text.includes("@") ||
    text.includes("://") ||
    /\p{Nd}{7}/u.test(text.replace(/[\s\p{Pd}.()[\]{}/+,_]/gu, ""))
  );
}

const linesOf = (value: string) =>
  value
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

function errorsOf(draft: Draft): Errors {
  const errors: Errors = {};
  if (draft.name.trim() === "") {
    errors.name = TEXT.name;
  } else if (holdsContactDetail(draft.name)) {
    errors.name = TEXT.nameContact;
  }
  const cents = parseMoney(draft.price);
  if (cents === null) {
    errors.price = TEXT.price;
  } else if (cents > MAX_PRICE_CENTS) {
    errors.price = TEXT.priceMax;
  }
  if (draft.type === "annual" && draft.partYear && draft.month === "") {
    errors.month = TEXT.month;
  }
  const features = linesOf(draft.features);
  if (features.length > 20) {
    errors.features = TEXT.featureCount;
  } else if (features.some((line) => [...line].length > 120)) {
    errors.features = TEXT.featureLength;
  }
  return errors;
}

export function PlanFormDialog({
  slug,
  plan,
  gstIncluded,
  onClose,
  onSaved,
  onStale,
}: {
  readonly slug: string;
  /** Null to add a plan. */
  readonly plan: Plan | null;
  /** The community's prices include GST. */
  readonly gstIncluded: boolean;
  readonly onClose: () => void;
  readonly onSaved: () => void;
  readonly onStale: () => void;
}) {
  const writes = useMembershipWrites();
  const formId = useId();
  const [base, setBase] = useState(plan);
  const [draft, setDraft] = useState(() => draftOf(plan));
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const nameInput = useRef<HTMLInputElement>(null);
  const priceInput = useRef<HTMLInputElement>(null);
  const monthInput = useRef<HTMLSelectElement>(null);
  const featuresInput = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const change = (part: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...part }));
    // What was said about a field no longer applies once it is changed. The month is asked for by
    // the type and the part-year box too.
    setErrors((current) => {
      const next = { ...current };
      for (const key of Object.keys(part)) {
        delete next[key === "type" || key === "partYear" ? "month" : (key as keyof Errors)];
      }
      return next;
    });
  };

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || writes.writesOff) {
      return;
    }
    const found = errorsOf(draft);
    setErrors(found);
    const order: [keyof Errors, RefObject<HTMLElement | null>][] = [
      ["name", nameInput],
      ["price", priceInput],
      ["month", monthInput],
      ["features", featuresInput],
    ];
    const first = order.find(([key]) => found[key] !== undefined);
    if (first !== undefined) {
      first[1].current?.focus();
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setProblem(null);
    setNotice("");
    const partYear = draft.type === "annual" && draft.partYear;
    const fields = {
      communitySlug: slug,
      name: draft.name,
      type: draft.type,
      priceCents: parseMoney(draft.price) as number,
      partYearPrice: partYear,
      termStartMonth: partYear ? Number(draft.month) : null,
      description: draft.description.trim() === "" ? null : draft.description,
      features: linesOf(draft.features),
      status: draft.status,
    };
    const outcome =
      base === null
        ? await createPlan(fields, () => alive.current)
        : await updatePlan({ ...fields, id: base.id, version: base.version }, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setSaving(false);
    if (outcome.kind === "ok") {
      onSaved();
      return;
    }
    if (outcome.kind === "failed" && outcome.error === "name_taken") {
      setErrors({ name: MESSAGES.nameTaken });
      nameInput.current?.focus();
      return;
    }
    setProblem(
      outcome.kind === "failed" && outcome.error === "conflict"
        ? MESSAGES.planConflict
        : writes.explain(outcome, TEXT.failed, { gone: MESSAGES.planGone }),
    );
    if (outcome.kind === "failed" && (outcome.status === 404 || outcome.status === 409)) {
      onStale();
    }
  }

  async function loadNewer() {
    if (inFlight.current || base === null) {
      return;
    }
    inFlight.current = true;
    const outcome = await listPlans(slug, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    if (outcome.kind !== "ok") {
      setProblem(writes.explain(outcome, TEXT.loadFailed));
      return;
    }
    const newer = outcome.data.plans.find((each) => each.id === base.id);
    if (newer === undefined) {
      setProblem(MESSAGES.planGone);
      return;
    }
    const old = draftOf(base);
    setBase(newer);
    setDraft((typed) => merge(typed, old, draftOf(newer)));
    setProblem(null);
    setNotice(TEXT.loaded);
    nameInput.current?.focus();
  }

  const error = (key: keyof Errors) =>
    errors[key] === undefined ? {} : { error: errors[key] as string };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) {
          onClose();
        }
      }}
      title={plan === null ? "Add plan" : "Edit plan"}
      footer={
        <>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            form={formId}
            disabled={saving || writes.writesOff}
            focusableWhenDisabled
          >
            Save
          </Button>
        </>
      }
    >
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {notice}
      </div>
      {problem !== null ? (
        <Alert variant="destructive" role="alert">
          <div className="grid justify-items-start gap-2">
            <span>{problem}</span>
            {problem === MESSAGES.planConflict ? (
              <Button type="button" variant="outline" onClick={() => void loadNewer()}>
                Load the newer version
              </Button>
            ) : null}
          </div>
        </Alert>
      ) : null}
      <form id={formId} noValidate onSubmit={(event) => void save(event)} className="grid gap-3">
        <Field label="Name" help={TEXT.nameHelp} {...error("name")}>
          <Input
            ref={nameInput}
            value={draft.name}
            maxLength={120}
            autoComplete="off"
            onChange={(event) => {
              change({ name: event.target.value });
            }}
          />
        </Field>
        <Field label="Type">
          <Select
            value={draft.type}
            onChange={(event) => {
              change({ type: event.target.value === "monthly" ? "monthly" : "annual" });
            }}
          >
            <option value="annual">Annual</option>
            <option value="monthly">Monthly</option>
          </Select>
        </Field>
        <Field
          label={gstIncluded ? "Price in A$, including GST" : "Price in A$"}
          {...error("price")}
        >
          <Input
            ref={priceInput}
            value={draft.price}
            inputMode="decimal"
            autoComplete="off"
            onChange={(event) => {
              change({ price: event.target.value });
            }}
          />
        </Field>
        {draft.type === "annual" ? (
          <>
            <div className="grid justify-items-start gap-1">
              <Checkbox
                label="Part-year price"
                aria-describedby={`${formId}-part`}
                checked={draft.partYear}
                onChange={(event) => {
                  change({ partYear: event.target.checked });
                }}
              />
              <p id={`${formId}-part`} className="m-0 text-sm text-muted-foreground">
                {TEXT.partYear}
              </p>
            </div>
            {draft.partYear ? (
              <Field label="Year starts in" {...error("month")}>
                <Select
                  ref={monthInput}
                  value={draft.month}
                  onChange={(event) => {
                    change({ month: event.target.value });
                  }}
                >
                  <option value="">Choose a month</option>
                  {MONTHS.map((month, index) => (
                    <option key={month} value={String(index + 1)}>
                      {month}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
          </>
        ) : null}
        <Field label="Description (optional)">
          <Textarea
            value={draft.description}
            maxLength={2000}
            onChange={(event) => {
              change({ description: event.target.value });
            }}
          />
        </Field>
        <Field label="Features (optional)" help={TEXT.features} {...error("features")}>
          <Textarea
            ref={featuresInput}
            value={draft.features}
            onChange={(event) => {
              change({ features: event.target.value });
            }}
          />
        </Field>
        <Field label="Status" help="Only a published plan can be given to a member.">
          <Select
            value={draft.status}
            onChange={(event) => {
              change({ status: event.target.value === "published" ? "published" : "draft" });
            }}
          >
            <option value="draft">Draft</option>
            <option value="published">Published</option>
          </Select>
        </Field>
      </form>
    </Dialog>
  );
}
