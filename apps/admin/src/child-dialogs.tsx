import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  Dialog,
  Field,
  Input,
  Panel,
  Select,
  Skeleton,
  Textarea,
} from "@community-hub/ui";
import { type FormEvent, useId, useLayoutEffect, useRef, useState } from "react";

import { post } from "./api";
import { ADDRESS_MAX_LENGTH, ADDRESS_TOO_LONG, GENDER_OPTIONS } from "./contact-fields";
import { readErrorCode } from "./duplicate-deleted";
import { type HouseholdItem, formatFamilyDate } from "./family-status";
import { refusalText, useWritesOff } from "./writes-off";

// The Edit, Move and Delete dialogs for one child, and the Deleted children panel (Community Admin
// only). Every write names the child by id and sends the version it was read at. The service is the
// authority for every refusal; the form checks only what it can know without asking.
//
// Each request checks a generation before it touches state, after the answer and again after its
// json() body. A community switch moves the generation on, so a late answer from the old community
// changes nothing and calls nothing (the page reads its family again only for the new one).

export const LABEL_REFUSED =
  "The household name can't include a child's name. Use the family name.";
// The conflict text for the Edit dialog, which has a Reload control beside it.
export const CHILD_VERSION_CONFLICT = "This child was changed. Reload to see the latest.";
// The conflict text where there is no Reload control (Move, Delete, Restore): close and open the family.
export const CHILD_VERSION_CONFLICT_CLOSE =
  "Someone else changed this child. Close this and open the family again to see the latest.";
export const CHILD_UNDER_18 = "A child must be under 18. Adults are added with Add adult.";

const SAVE_FAILED = "Unable to save. Try again.";
const NOT_ALLOWED = "Not allowed";
const NOT_FOUND = "Not found";
const INVALID_INPUT = "Invalid input";
const DUPLICATE_CONTACT = "Someone in this family already has this email or phone.";
const NOTHING_TO_SAVE = "Enter at least one detail to change, or tick Clear, before you save.";
const CLEAR_AND_TYPE = "For each detail, either type a new value or tick Clear, not both.";
const SAME_FAMILY = "Choose a different family.";
const INVALID_GUARDIAN = "Choose a guardian who is an adult in that family.";
const MOVE_LABEL_REFUSED =
  "That family's name includes this child's name, so the child can't move there. Choose another family.";
const MOVE_NOT_FOUND = "That family is not available. Choose another family.";
const PAGED_NOTICE = "The household list is paged. Only currently loaded households are offered.";

export type ChildTarget = {
  householdId: string;
  personId: string;
  label: string;
  version: number;
  // The guardian links this child has in this family. A move removes them.
  guardianLinkCount: number;
};

export type ChildActionKind = "edit" | "move" | "delete";

export type ChildAction = { kind: ChildActionKind; child: ChildTarget };

export type DeletedChildItem = {
  personId: string;
  version: number;
  deletedAt: string;
  purgeAfter: string;
};

type TargetAdult = { personId: string; givenName: string; familyName: string };

// What a write's answer says, read once the body (if any) has been read.
type Answer =
  { kind: "ok" } | { kind: "network" } | { kind: "refused"; status: number; code: string | null };

async function answerOf(response: Response | "unavailable"): Promise<Answer> {
  if (response === "unavailable") {
    return { kind: "network" };
  }
  if (response.status === 200) {
    return { kind: "ok" };
  }
  return { kind: "refused", status: response.status, code: await readErrorCode(response) };
}

// reloadControl is true only where the dialog shows a Reload button beside the conflict (Edit).
function writeNotice(answer: Answer, reloadControl = false): string {
  if (answer.kind !== "refused") {
    return SAVE_FAILED;
  }
  const { status, code } = answer;
  const refusal = refusalText(status);
  if (refusal !== null) return refusal;
  if (status === 403) return NOT_ALLOWED;
  if (status === 404) return NOT_FOUND;
  if (status === 400) return INVALID_INPUT;
  if (status === 409 && code === "version_conflict") {
    return reloadControl ? CHILD_VERSION_CONFLICT : CHILD_VERSION_CONFLICT_CLOSE;
  }
  if (status === 409 && code === "duplicate_contact") return DUPLICATE_CONTACT;
  if (status === 422 && code === "invalid_date") return CHILD_UNDER_18;
  if (status === 422 && code === "label_contains_child_name") return LABEL_REFUSED;
  return SAVE_FAILED;
}

function moveNotice(answer: Answer): string {
  if (answer.kind === "refused") {
    if (answer.status === 422 && answer.code === "same_household") return SAME_FAMILY;
    if (answer.status === 422 && answer.code === "invalid_guardian") return INVALID_GUARDIAN;
    if (answer.status === 422 && answer.code === "label_contains_child_name") {
      return MOVE_LABEL_REFUSED;
    }
    if (answer.status === 404) return MOVE_NOT_FOUND;
  }
  return writeNotice(answer);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// The adults of the family a child may move to. Only the id and the two names are taken.
function readTargetAdults(value: unknown): TargetAdult[] | null {
  if (!isRecord(value) || !Array.isArray(value.adults)) {
    return null;
  }
  const adults: TargetAdult[] = [];
  for (const entry of value.adults) {
    if (isRecord(entry) && typeof entry.personId === "string") {
      adults.push({
        personId: entry.personId,
        givenName: typeof entry.givenName === "string" ? entry.givenName : "",
        familyName: typeof entry.familyName === "string" ? entry.familyName : "",
      });
    }
  }
  return adults;
}

// The generation moves on at each community switch, in a layout effect so that no answer from the
// old community can land between the render and the effect.
function useSlugGeneration(slug: string) {
  const generation = useRef(0);
  useLayoutEffect(() => {
    generation.current += 1;
  }, [slug]);
  return generation;
}

// A successful child action closes its dialog without returning focus to the trigger: that trigger is
// gone once the family is read again, and the family screen moves focus to a target that exists (B1).
function useSuccessFocus() {
  const done = useRef(false);
  return {
    markDone: () => {
      done.current = true;
    },
    finalFocus: () => !done.current,
  };
}

type DialogProps = {
  slug: string;
  child: ChildTarget;
  onDone: () => void;
  onClose: () => void;
  onPaymentRequired: () => void;
};

const CLEARABLE = ["email", "phone", "gender", "address"] as const;
type Clearable = (typeof CLEARABLE)[number];

function EditChildDialog({ slug, child, onDone, onClose, onPaymentRequired }: DialogProps) {
  const formId = useId();
  const { writesOff } = useWritesOff();
  const generation = useSlugGeneration(slug);
  const success = useSuccessFocus();
  // Never prefilled: each field starts empty, and an empty field keeps its value.
  const [givenName, setGivenName] = useState("");
  const [familyName, setFamilyName] = useState("");
  const [dateOfBirth, setDateOfBirth] = useState("");
  const [gender, setGender] = useState("");
  const [address, setAddress] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [clearing, setClearing] = useState<Record<Clearable, boolean>>({
    email: false,
    phone: false,
    gender: false,
    address: false,
  });
  const [notice, setNotice] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [retryable, setRetryable] = useState(false);
  const [pending, setPending] = useState(false);

  const values: Record<Clearable | "givenName" | "familyName" | "dateOfBirth", string> = {
    givenName: givenName.trim(),
    familyName: familyName.trim(),
    dateOfBirth: dateOfBirth.trim(),
    gender,
    address: address.trim(),
    email: email.trim(),
    phone: phone.trim(),
  };

  async function save(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault();
    if (writesOff || pending) {
      return;
    }
    setConflict(false);
    setRetryable(false);
    const cleared = CLEARABLE.filter((field) => clearing[field]);
    const typed = (
      ["givenName", "familyName", "dateOfBirth", "gender", "address", "email", "phone"] as const
    ).filter((field) => values[field] !== "");
    // The form refuses an empty save: the service would refuse it too, but the user should not have
    // to send it to learn that.
    if (typed.length === 0 && cleared.length === 0) {
      setNotice(NOTHING_TO_SAVE);
      return;
    }
    if (cleared.some((field) => values[field] !== "")) {
      setNotice(CLEAR_AND_TYPE);
      return;
    }
    if (values.address.length > ADDRESS_MAX_LENGTH) {
      setNotice(ADDRESS_TOO_LONG);
      return;
    }
    setNotice(null);

    const body: Record<string, unknown> = {
      communitySlug: slug,
      personId: child.personId,
      version: child.version,
    };
    for (const field of typed) {
      body[field] = values[field];
    }
    if (cleared.length > 0) {
      body.clear = cleared;
    }

    const mine = generation.current;
    setPending(true);
    const answer = await answerOf(await post("/v1/households/members/minor/update", body));
    if (generation.current !== mine) {
      return;
    }
    setPending(false);
    if (answer.kind === "ok") {
      success.markDone();
      onDone();
      return;
    }
    if (answer.kind === "refused" && answer.status === 402) {
      onPaymentRequired();
    }
    setConflict(
      answer.kind === "refused" && answer.status === 409 && answer.code === "version_conflict",
    );
    setNotice(writeNotice(answer, true));
    setRetryable(answer.kind === "network");
  }

  const addressTooLong = values.address.length > ADDRESS_MAX_LENGTH;
  const help = "Leave empty to keep";

  return (
    <Dialog
      open
      finalFocus={success.finalFocus}
      onOpenChange={(open) => {
        if (!open && !pending) {
          onClose();
        }
      }}
      title="Edit child"
      footer={
        <>
          <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          {writesOff ? null : (
            <Button type="submit" form={formId} disabled={pending}>
              Save child
            </Button>
          )}
        </>
      }
    >
      <div className="grid gap-4">
        {notice !== null ? (
          <Alert variant="destructive" role="alert">
            <span>{notice}</span>
            {retryable ? (
              <Button type="button" onClick={() => void save()}>
                Retry
              </Button>
            ) : null}
            {conflict ? (
              <Button
                type="button"
                onClick={() => {
                  success.markDone();
                  onDone();
                }}
              >
                Reload
              </Button>
            ) : null}
          </Alert>
        ) : null}

        <form id={formId} onSubmit={(event) => void save(event)} className="grid gap-4">
          <Field label="Given name" help={help}>
            <Input
              id={`${formId}-given-name`}
              value={givenName}
              onChange={(e) => setGivenName(e.target.value)}
            />
          </Field>
          <Field label="Family name" help={help}>
            <Input
              id={`${formId}-family-name`}
              value={familyName}
              onChange={(e) => setFamilyName(e.target.value)}
            />
          </Field>
          <Field label="Date of birth" help={help}>
            <Input
              id={`${formId}-dob`}
              type="date"
              value={dateOfBirth}
              onChange={(e) => setDateOfBirth(e.target.value)}
            />
          </Field>
          <Field label="Gender" help={help}>
            <Select
              id={`${formId}-gender`}
              value={gender}
              onChange={(e) => setGender(e.target.value)}
            >
              <option value="">Not changed</option>
              {GENDER_OPTIONS.filter((option) => option.value !== "").map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="Address"
            help={help}
            {...(addressTooLong ? { error: ADDRESS_TOO_LONG } : {})}
          >
            <Textarea
              id={`${formId}-address`}
              value={address}
              onChange={(e) => setAddress(e.target.value)}
            />
          </Field>
          <Field label="Email" help={help}>
            <Input
              id={`${formId}-email`}
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </Field>
          <Field label="Phone" help={help}>
            <Input
              id={`${formId}-phone`}
              type="tel"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
            />
          </Field>

          <fieldset className="grid gap-2">
            <legend>Clear a detail</legend>
            {CLEARABLE.map((field) => (
              <Checkbox
                key={field}
                label={`Clear ${field}`}
                checked={clearing[field]}
                onChange={(e) =>
                  setClearing((current) => ({ ...current, [field]: e.target.checked }))
                }
              />
            ))}
          </fieldset>
        </form>
      </div>
    </Dialog>
  );
}

function MoveChildDialog({
  slug,
  child,
  households,
  paged,
  onDone,
  onClose,
  onPaymentRequired,
}: DialogProps & { households: HouseholdItem[]; paged: boolean }) {
  const { writesOff } = useWritesOff();
  const generation = useSlugGeneration(slug);
  const success = useSuccessFocus();
  const [targetId, setTargetId] = useState("");
  const [adults, setAdults] = useState<TargetAdult[] | null>(null);
  const [adultsLoading, setAdultsLoading] = useState(false);
  const [adultsError, setAdultsError] = useState(false);
  const [guardianId, setGuardianId] = useState("");
  const [reviewing, setReviewing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [retryable, setRetryable] = useState(false);
  const [pending, setPending] = useState(false);

  const choices = households.filter((household) => household.householdId !== child.householdId);

  // The guardian picker lists the chosen family's adults, read when the family is picked.
  async function pickFamily(id: string) {
    const mine = ++generation.current;
    setTargetId(id);
    setAdults(null);
    setAdultsError(false);
    setGuardianId("");
    setReviewing(false);
    setNotice(null);
    setRetryable(false);
    if (id === "") {
      setAdultsLoading(false);
      return;
    }
    setAdultsLoading(true);
    const response = await post("/v1/households/read", { communitySlug: slug, householdId: id });
    if (generation.current !== mine) {
      return;
    }
    if (response === "unavailable" || response.status !== 200) {
      setAdultsLoading(false);
      setAdultsError(true);
      return;
    }
    try {
      const data: unknown = await response.json();
      if (generation.current !== mine) {
        return;
      }
      const parsed = readTargetAdults(data);
      setAdultsLoading(false);
      if (parsed === null) {
        setAdultsError(true);
        return;
      }
      setAdults(parsed);
      setGuardianId(parsed[0]?.personId ?? "");
    } catch {
      if (generation.current !== mine) {
        return;
      }
      setAdultsLoading(false);
      setAdultsError(true);
    }
  }

  async function confirmMove() {
    if (writesOff || pending || targetId === "" || guardianId === "") {
      return;
    }
    setNotice(null);
    setRetryable(false);
    const mine = generation.current;
    setPending(true);
    const answer = await answerOf(
      await post("/v1/households/members/minor/move", {
        communitySlug: slug,
        personId: child.personId,
        version: child.version,
        targetHouseholdId: targetId,
        guardianId,
      }),
    );
    if (generation.current !== mine) {
      return;
    }
    setPending(false);
    if (answer.kind === "ok") {
      success.markDone();
      onDone();
      return;
    }
    if (answer.kind === "refused" && answer.status === 402) {
      onPaymentRequired();
    }
    setReviewing(false);
    setNotice(moveNotice(answer));
    setRetryable(answer.kind === "network");
  }

  const links = child.guardianLinkCount;
  const canReview =
    !pending && !adultsLoading && adults !== null && adults.length > 0 && guardianId !== "";

  return (
    <Dialog
      open
      finalFocus={success.finalFocus}
      onOpenChange={(open) => {
        if (!open && !pending) {
          onClose();
        }
      }}
      title="Move child"
      footer={
        <>
          <Button type="button" variant="outline" disabled={pending} onClick={onClose}>
            Cancel
          </Button>
          {writesOff ? null : reviewing ? (
            <>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => setReviewing(false)}
              >
                Back
              </Button>
              <Button type="button" disabled={pending} onClick={() => void confirmMove()}>
                Confirm move
              </Button>
            </>
          ) : (
            <Button type="button" disabled={!canReview} onClick={() => setReviewing(true)}>
              Review move
            </Button>
          )}
        </>
      }
    >
      <div className="grid gap-4">
        {notice !== null ? (
          <Alert variant="destructive" role="alert">
            <span>{notice}</span>
            {retryable ? (
              <Button type="button" onClick={() => void confirmMove()}>
                Retry
              </Button>
            ) : null}
          </Alert>
        ) : null}

        {reviewing ? (
          <p>
            This removes {links} guardian {links === 1 ? "link" : "links"} from this family.{" "}
            {child.label} joins the family you chose, with the guardian you picked.
          </p>
        ) : (
          <>
            <Field label="Family to move to">
              <Select
                id={`move-child-target-${child.personId}`}
                value={targetId}
                disabled={pending}
                aria-describedby={paged ? "move-child-paged-notice" : undefined}
                onChange={(e) => void pickFamily(e.target.value)}
              >
                <option value="">Choose a family</option>
                {choices.map((household) => (
                  <option key={household.householdId} value={household.householdId}>
                    {household.label ? household.label : household.householdId}
                  </option>
                ))}
              </Select>
            </Field>
            {paged ? (
              <p id="move-child-paged-notice" className="text-sm text-muted-foreground">
                {PAGED_NOTICE}
              </p>
            ) : null}

            {adultsLoading ? <Skeleton /> : null}
            {adultsError ? (
              <Alert variant="destructive" role="alert">
                <span>Failed to load that family</span>
              </Alert>
            ) : null}
            {adults !== null && adults.length === 0 ? (
              <p>That family has no adults to be guardian. Add an adult to it first.</p>
            ) : null}
            {adults !== null && adults.length > 0 ? (
              <Field label="Guardian in that family">
                <Select
                  id={`move-child-guardian-${child.personId}`}
                  value={guardianId}
                  disabled={pending}
                  onChange={(e) => setGuardianId(e.target.value)}
                >
                  {adults.map((adult) => (
                    <option key={adult.personId} value={adult.personId}>
                      {adult.givenName} {adult.familyName}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}
          </>
        )}
      </div>
    </Dialog>
  );
}

function DeleteChildDialog({
  slug,
  child,
  onDone,
  onClose,
  onPaymentRequired,
  onRefused,
}: DialogProps & { onRefused: (words: string) => void }) {
  const generation = useSlugGeneration(slug);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryable, setRetryable] = useState(false);

  async function confirm() {
    if (pending) {
      return;
    }
    setError(null);
    setRetryable(false);
    const mine = generation.current;
    setPending(true);
    const answer = await answerOf(
      await post("/v1/households/members/minor/delete", {
        communitySlug: slug,
        personId: child.personId,
        version: child.version,
      }),
    );
    if (generation.current !== mine) {
      return;
    }
    setPending(false);
    if (answer.kind === "ok") {
      onDone();
      return;
    }
    if (answer.kind === "refused" && answer.status === 402) {
      onPaymentRequired();
    }
    const refusal = answer.kind === "refused" ? refusalText(answer.status) : null;
    if (refusal !== null) {
      // The dialog only asks: it closes, and the sentence shows on the page.
      onClose();
      onRefused(refusal);
      return;
    }
    setError(writeNotice(answer));
    setRetryable(answer.kind === "network");
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open && !pending) {
          onClose();
        }
      }}
      title="Delete child?"
      description="This child is hidden now and erased after 30 days. A Community Admin can restore them until then."
      confirmLabel={retryable ? "Retry" : "Delete child"}
      cancelLabel="Cancel"
      tone="danger"
      onConfirm={() => void confirm()}
      pending={pending}
      {...(error !== null ? { error } : {})}
    />
  );
}

// The dialog for the one child action in progress, if any. The page clears `action` when the
// community changes, so a late answer from the old community has no dialog to reach.
export function ChildActionDialog({
  slug,
  action,
  households,
  paged,
  onDone,
  onClose,
  onPaymentRequired,
  onRefused,
}: {
  slug: string;
  action: ChildAction | null;
  households: HouseholdItem[];
  paged: boolean;
  onDone: () => void;
  onClose: () => void;
  onPaymentRequired: () => void;
  onRefused: (words: string) => void;
}) {
  if (action === null) {
    return null;
  }
  const key = `${action.kind}-${action.child.personId}`;
  const shared = { slug, child: action.child, onDone, onClose, onPaymentRequired };
  if (action.kind === "edit") {
    return <EditChildDialog key={key} {...shared} />;
  }
  if (action.kind === "move") {
    return <MoveChildDialog key={key} {...shared} households={households} paged={paged} />;
  }
  return <DeleteChildDialog key={key} {...shared} onRefused={onRefused} />;
}

// The Deleted children panel. It names no child: each row is "Child (deleted <date>, erased on
// <date>)" and a Restore button. Restore is allowed even when every guardian is hidden.
export function DeletedChildrenPanel({
  slug,
  items,
  hideWrites,
  onRestored,
  onPaymentRequired,
}: {
  slug: string;
  items: DeletedChildItem[];
  hideWrites: boolean;
  onRestored: () => void;
  onPaymentRequired: () => void;
}) {
  const generation = useSlugGeneration(slug);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // The row whose restore failed on the network: Retry asks again for that one.
  const [retryItem, setRetryItem] = useState<DeletedChildItem | null>(null);

  async function restore(item: DeletedChildItem) {
    if (restoring !== null || hideWrites) {
      return;
    }
    setNotice(null);
    setRetryItem(null);
    const mine = generation.current;
    setRestoring(item.personId);
    const answer = await answerOf(
      await post("/v1/households/members/minor/restore", {
        communitySlug: slug,
        personId: item.personId,
        version: item.version,
      }),
    );
    if (generation.current !== mine) {
      return;
    }
    setRestoring(null);
    if (answer.kind === "ok") {
      onRestored();
      return;
    }
    if (answer.kind === "refused" && answer.status === 402) {
      onPaymentRequired();
    }
    setNotice(writeNotice(answer));
    setRetryItem(answer.kind === "network" ? item : null);
  }

  const restoreNames = restoreButtonNames(items);
  return (
    <Panel title="Deleted children" level={3}>
      {notice !== null ? (
        <Alert variant="destructive" role="alert">
          <span>{notice}</span>
          {retryItem !== null ? (
            <Button type="button" onClick={() => void restore(retryItem)}>
              Retry
            </Button>
          ) : null}
        </Alert>
      ) : null}
      <ul className="m-0 grid list-none gap-2 p-0">
        {items.map((item) => (
          <DeletedChildRow
            key={item.personId}
            item={item}
            restoreName={restoreNames.get(item.personId) ?? "Restore child"}
            busy={restoring !== null}
            showRestore={!hideWrites}
            onRestore={() => void restore(item)}
          />
        ))}
      </ul>
    </Panel>
  );
}

// The accessible name of each row's Restore button: "Restore child deleted <date>", with the position
// among the rows deleted that day when more than one was ("2 of 2"). It names no child.
function restoreButtonNames(items: DeletedChildItem[]): Map<string, string> {
  const dates = items.map((item) => formatFamilyDate(item.deletedAt));
  const names = new Map<string, string>();
  dates.forEach((date, index) => {
    const sameDay = dates.filter((other) => other === date).length;
    const position = dates.slice(0, index + 1).filter((other) => other === date).length;
    const suffix = sameDay > 1 ? `, ${position} of ${sameDay}` : "";
    names.set(items[index]?.personId ?? "", `Restore child deleted ${date}${suffix}`);
  });
  return names;
}

function DeletedChildRow({
  item,
  restoreName,
  busy,
  showRestore,
  onRestore,
}: {
  item: DeletedChildItem;
  restoreName: string;
  busy: boolean;
  showRestore: boolean;
  onRestore: () => void;
}) {
  const textId = useId();
  return (
    <li className="flex flex-wrap items-center gap-2">
      <span id={textId}>
        {`Child (deleted ${formatFamilyDate(item.deletedAt)}, erased on ${formatFamilyDate(item.purgeAfter)})`}
      </span>
      {showRestore ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          aria-label={restoreName}
          aria-describedby={textId}
          onClick={onRestore}
        >
          Restore child
        </Button>
      ) : null}
    </li>
  );
}

// Reads the Deleted children a Community Admin is sent: ids, a version and two dates. Anything else
// in an item (a name, a label) is dropped here, so no screen below can show it.
export function parseDeletedChildren(value: unknown): DeletedChildItem[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items: DeletedChildItem[] = [];
  for (const entry of value) {
    if (
      isRecord(entry) &&
      typeof entry.personId === "string" &&
      typeof entry.version === "number" &&
      typeof entry.deletedAt === "string" &&
      typeof entry.purgeAfter === "string"
    ) {
      items.push({
        personId: entry.personId,
        version: entry.version,
        deletedAt: entry.deletedAt,
        purgeAfter: entry.purgeAfter,
      });
    }
  }
  return items;
}
