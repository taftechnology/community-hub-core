import {
  Alert,
  Button,
  ColourField,
  Combobox,
  ConfirmDialog,
  DataTable,
  type DataTableColumn,
  DescriptionList,
  Dialog,
  DropdownMenu,
  type DropdownMenuEntry,
  EmptyState,
  Field,
  FilterBar,
  Input,
  Pagination,
  Panel,
  SearchableList,
  type SearchableListItem,
  Select,
  Skeleton,
  StatCard,
  StatusBadge,
  Textarea,
  TONE_KEYS,
  TONE_NAMES,
  type ToneKey,
} from "@community-hub/ui";
import {
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Link, useParams } from "react-router";

import { post, postNoStore } from "./api";
import { useCommunity } from "./community";
import { ContactFields, type ContactFormData, initialFormData } from "./contact-fields";
import { readAccessToken } from "./directory";
import { duplicateDeletedMessage, readErrorCode } from "./duplicate-deleted";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";
import { useWritesOff } from "./writes-off";

// ---------------------------------------------------------------------------------------------
// Shapes the service answers. Only the fields the screen shows are taken from an answer, so
// nothing else a route might carry about a person (or a child) can reach the page.
// ---------------------------------------------------------------------------------------------

type GroupKind = "group" | "ministry";
type GroupStatus = "active" | "archived";
type MemberRole = "leader" | "member";

type Leader = { personId: string; givenName: string; familyName: string };

type GroupRow = {
  id: string;
  name: string;
  description: string | null;
  kind: GroupKind;
  status: GroupStatus;
  category: string | null;
  colour: ToneKey;
  meetingDay: number | null;
  meetingTime: string | null;
  createdAt: string;
  updatedAt: string;
  memberCount: number;
  leaders: Leader[];
};

type GroupDetail = GroupRow & { location: string | null };

type GroupCounts = {
  totalGroups: number;
  activeGroups: number;
  archivedGroups: number;
  totalMembers: number;
};

type GroupListAnswer = {
  items: GroupRow[];
  page: number;
  pageSize: number;
  total: number;
  counts: GroupCounts;
  categories: string[];
};

// A child is an id and a label and nothing else: no name, contact, role or date (ADR 0017).
type Member =
  | {
      kind: "adult";
      personId: string;
      givenName: string;
      familyName: string;
      email: string | null;
      phone: string | null;
      role: MemberRole;
      addedAt: string;
    }
  | { kind: "child"; personId: string; label: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function isTone(value: unknown): value is ToneKey {
  return typeof value === "string" && (TONE_KEYS as readonly string[]).includes(value);
}

function parseLeader(value: unknown): Leader | null {
  if (!isRecord(value) || typeof value.personId !== "string") {
    return null;
  }
  return {
    personId: value.personId,
    givenName: str(value.givenName) ?? "",
    familyName: str(value.familyName) ?? "",
  };
}

function parseGroup(value: unknown): GroupRow | null {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    typeof value.createdAt !== "string" ||
    typeof value.updatedAt !== "string"
  ) {
    return null;
  }
  const leaders: Leader[] = [];
  if (Array.isArray(value.leaders)) {
    for (const leader of value.leaders) {
      const parsed = parseLeader(leader);
      if (parsed !== null) {
        leaders.push(parsed);
      }
    }
  }
  return {
    id: value.id,
    name: value.name,
    description: str(value.description),
    kind: value.kind === "ministry" ? "ministry" : "group",
    status: value.status === "archived" ? "archived" : "active",
    category: str(value.category),
    colour: isTone(value.colour) ? value.colour : "blue",
    meetingDay: typeof value.meetingDay === "number" ? value.meetingDay : null,
    meetingTime: str(value.meetingTime),
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    memberCount: count(value.memberCount),
    leaders,
  };
}

function parseListAnswer(value: unknown): GroupListAnswer | null {
  if (!isRecord(value) || !Array.isArray(value.items) || !isRecord(value.counts)) {
    return null;
  }
  const items: GroupRow[] = [];
  for (const item of value.items) {
    const parsed = parseGroup(item);
    if (parsed !== null) {
      items.push(parsed);
    }
  }
  const categories = Array.isArray(value.categories)
    ? value.categories.filter((entry): entry is string => typeof entry === "string")
    : [];
  return {
    items,
    page: Math.max(1, count(value.page)),
    pageSize: Math.max(1, count(value.pageSize) || 25),
    total: count(value.total),
    counts: {
      totalGroups: count(value.counts.totalGroups),
      activeGroups: count(value.counts.activeGroups),
      archivedGroups: count(value.counts.archivedGroups),
      totalMembers: count(value.counts.totalMembers),
    },
    categories,
  };
}

function parseDetail(value: unknown): GroupDetail | null {
  if (!isRecord(value) || !isRecord(value.group)) {
    return null;
  }
  const group = parseGroup(value.group);
  if (group === null) {
    return null;
  }
  return { ...group, location: str(value.group.location) };
}

function parseMembers(value: unknown): Member[] | null {
  if (!isRecord(value) || !Array.isArray(value.members)) {
    return null;
  }
  const members: Member[] = [];
  for (const entry of value.members) {
    if (!isRecord(entry) || typeof entry.personId !== "string") {
      continue;
    }
    if (entry.kind === "child") {
      // Only the id and the label are taken from a child's row.
      members.push({ kind: "child", personId: entry.personId, label: str(entry.label) ?? "Child" });
    } else if (entry.kind === "adult") {
      members.push({
        kind: "adult",
        personId: entry.personId,
        givenName: str(entry.givenName) ?? "",
        familyName: str(entry.familyName) ?? "",
        email: str(entry.email),
        phone: str(entry.phone),
        role: entry.role === "leader" ? "leader" : "member",
        addedAt: str(entry.addedAt) ?? "",
      });
    }
  }
  return members;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Words and formats
// ---------------------------------------------------------------------------------------------

const MAX_PICKED = 50;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

const STALE_MESSAGE = "This group changed. Reload to see the latest.";
const DUPLICATE_ON_FORM = "A group with this name already exists.";
const DUPLICATE_ON_RESTORE = "An active group already has this name. Rename one of them first.";
const ARCHIVED_MESSAGE = "This group is archived. Restore it to change it.";
const ALREADY_MEMBER_MESSAGE =
  "Someone you picked is already a member. Close this and reload to see the latest members.";
const LOAD_FAILED = "Could not load. Try again.";
const SAVE_FAILED = "Could not save. Try again.";
const NAME_GUIDANCE = "Do not use a child's name in a group name.";

// Written out in full so Tailwind can see each class. Colour is never the only signal: every use
// is beside the group's name or the tone's own name.
export const TONE_CHIP: Record<ToneKey, string> = {
  blue: "bg-tone-blue-tint text-tone-blue-ink border-tone-blue-ink",
  green: "bg-tone-green-tint text-tone-green-ink border-tone-green-ink",
  orange: "bg-tone-orange-tint text-tone-orange-ink border-tone-orange-ink",
  violet: "bg-tone-violet-tint text-tone-violet-ink border-tone-violet-ink",
  pink: "bg-tone-pink-tint text-tone-pink-ink border-tone-pink-ink",
  fuchsia: "bg-tone-fuchsia-tint text-tone-fuchsia-ink border-tone-fuchsia-ink",
  teal: "bg-tone-teal-tint text-tone-teal-ink border-tone-teal-ink",
  amber: "bg-tone-amber-tint text-tone-amber-ink border-tone-amber-ink",
  rose: "bg-tone-rose-tint text-tone-rose-ink border-tone-rose-ink",
  cyan: "bg-tone-cyan-tint text-tone-cyan-ink border-tone-cyan-ink",
};

export const TONE_DOT: Record<ToneKey, string> = {
  blue: "bg-tone-blue-ink",
  green: "bg-tone-green-ink",
  orange: "bg-tone-orange-ink",
  violet: "bg-tone-violet-ink",
  pink: "bg-tone-pink-ink",
  fuchsia: "bg-tone-fuchsia-ink",
  teal: "bg-tone-teal-ink",
  amber: "bg-tone-amber-ink",
  rose: "bg-tone-rose-ink",
  cyan: "bg-tone-cyan-ink",
};

function None() {
  return <span className="text-muted-foreground">None</span>;
}

function formatDate(iso: string): ReactNode {
  const date = new Date(iso);
  if (iso === "" || Number.isNaN(date.getTime())) {
    return <None />;
  }
  return new Intl.DateTimeFormat("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "Australia/Sydney",
  }).format(date);
}

// "19:00" reads as "7:00 pm".
function formatTime(time: string): string {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (match === null) {
    return time;
  }
  const hour = Number(match[1]);
  const suffix = hour < 12 ? "am" : "pm";
  const twelve = hour % 12 === 0 ? 12 : hour % 12;
  return `${twelve}:${match[2]} ${suffix}`;
}

function meetingText(day: number | null, time: string | null): string | null {
  const dayName = day !== null ? DAYS[day - 1] : undefined;
  if (dayName === undefined) {
    return null;
  }
  return time !== null ? `${dayName} ${formatTime(time)}` : dayName;
}

function leaderNames(leaders: Leader[], limit: number | null): string | null {
  if (leaders.length === 0) {
    return null;
  }
  const names = leaders.map((leader) => `${leader.givenName} ${leader.familyName}`.trim());
  if (limit === null || names.length <= limit) {
    return names.join(", ");
  }
  return `${names.slice(0, limit).join(", ")} +${names.length - limit}`;
}

function memberLabel(member: Member): string {
  return member.kind === "child" ? member.label : `${member.givenName} ${member.familyName}`.trim();
}

function ColourChip({ colour }: { colour: ToneKey }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2 text-[13px] leading-[20px] font-semibold whitespace-nowrap ${TONE_CHIP[colour]}`}
    >
      <span aria-hidden="true" className={`size-2.5 rounded-full ${TONE_DOT[colour]}`} />
      {TONE_NAMES[colour]}
    </span>
  );
}

function StatusLabel({ status }: { status: GroupStatus }) {
  return (
    <StatusBadge tone={status === "active" ? "success" : "neutral"}>
      {status === "active" ? "Active" : "Archived"}
    </StatusBadge>
  );
}

// ---------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------

type Failure = { ok: false; status: number | null; code: string | null };
type Outcome = { ok: true; response: Response } | Failure;

async function write(path: string, body: Record<string, unknown>): Promise<Outcome> {
  const response = await post(path, body);
  if (response === "unavailable") {
    return { ok: false, status: null, code: null };
  }
  if (response.status >= 200 && response.status < 300) {
    return { ok: true, response };
  }
  const code = response.status === 409 ? await readErrorCode(response) : null;
  return { ok: false, status: response.status, code };
}

function failureMessage(failure: Failure): string {
  if (failure.status === 403) {
    return "You do not have permission to do that.";
  }
  if (failure.status === 404) {
    return "This group or contact no longer exists. Reload to see the latest.";
  }
  if (failure.status === 409) {
    switch (failure.code) {
      case "stale":
        return STALE_MESSAGE;
      case "group_archived":
        return ARCHIVED_MESSAGE;
      case "duplicate_name":
        return DUPLICATE_ON_RESTORE;
      case "already_member":
        return ALREADY_MEMBER_MESSAGE;
      default:
        break;
    }
  }
  return SAVE_FAILED;
}

// ---------------------------------------------------------------------------------------------
// Contact search for the member pickers (the existing /v1/people/list search)
// ---------------------------------------------------------------------------------------------

// A Community Admin's picker also lists the children, each as "Child N (<family>)", with the same N the
// family screen gives that child (the list answers it as label; it is never a name). The children's
// list cannot be searched by name, so a search term narrows it by the family's name. A failed answer
// adds no child and leaves the adults as they are.
async function loadChildPickerItems(slug: string, term: string): Promise<SearchableListItem[]> {
  const response = await post("/v1/people/list", { communitySlug: slug, kind: "minors" });
  if (response === "unavailable" || response.status !== 200) {
    return [];
  }
  const data = await readJson(response);
  if (!isRecord(data) || !Array.isArray(data.items)) {
    return [];
  }
  const needle = term.toLocaleLowerCase("en-AU");
  const items: SearchableListItem[] = [];
  for (const entry of data.items) {
    if (!isRecord(entry) || typeof entry.personId !== "string") {
      continue;
    }
    const family = str(entry.householdLabel);
    if (needle !== "" && !(family ?? "").toLocaleLowerCase("en-AU").includes(needle)) {
      continue;
    }
    // The label is "Child N" from the list. Anything else falls back to the bare "Child".
    const number =
      typeof entry.label === "string" && /^Child \d+$/.test(entry.label) ? entry.label : "Child";
    items.push({ id: entry.personId, label: `${number} (${family ?? "family with no name"})` });
  }
  return items;
}

function usePeopleSearch(
  slug: string,
  excluded: ReadonlySet<string>,
  enabled = true,
  childrenVisible = false,
) {
  const [found, setFound] = useState<SearchableListItem[]>([]);
  const [loading, setLoading] = useState(enabled);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);

  const search = useCallback(
    async (term: string) => {
      const mine = ++generation.current;
      setLoading(true);
      setFailed(false);
      const trimmed = term.trim();
      const response = await post("/v1/people/list", {
        communitySlug: slug,
        kind: "adults",
        ...(trimmed !== "" ? { search: trimmed } : {}),
      });
      if (generation.current !== mine) {
        return;
      }
      setLoading(false);
      if (response === "unavailable" || response.status !== 200) {
        setFailed(true);
        return;
      }
      const data = await readJson(response);
      if (generation.current !== mine) {
        return;
      }
      if (!isRecord(data) || !Array.isArray(data.items)) {
        setFailed(true);
        return;
      }
      const items: SearchableListItem[] = [];
      for (const entry of data.items) {
        if (!isRecord(entry) || typeof entry.id !== "string" || entry.isMinor === true) {
          continue;
        }
        const label = `${str(entry.givenName) ?? ""} ${str(entry.familyName) ?? ""}`.trim();
        const email = str(entry.email);
        items.push({ id: entry.id, label, ...(email !== null ? { hint: email } : {}) });
      }
      if (childrenVisible) {
        const children = await loadChildPickerItems(slug, trimmed);
        if (generation.current !== mine) {
          return;
        }
        items.push(...children);
      }
      setFound(items);
    },
    [slug, childrenVisible],
  );

  useEffect(() => {
    if (enabled) {
      void search("");
    }
  }, [enabled, search]);

  const addFound = useCallback((item: SearchableListItem) => {
    setFound((current) => [item, ...current.filter((entry) => entry.id !== item.id)]);
  }, []);

  return {
    items: found.filter((item) => !excluded.has(item.id)),
    loading,
    failed,
    search,
    addFound,
  };
}

// ---------------------------------------------------------------------------------------------
// Create and edit form
// ---------------------------------------------------------------------------------------------

type FormValues = {
  name: string;
  description: string;
  kind: GroupKind;
  category: string;
  colour: ToneKey;
  location: string;
  meetingDay: string;
  meetingTime: string;
};

type FormErrors = Partial<Record<keyof FormValues, string>>;

const EMPTY_FORM: FormValues = {
  name: "",
  description: "",
  kind: "group",
  category: "",
  colour: "blue",
  location: "",
  meetingDay: "",
  meetingTime: "",
};

function valuesFromDetail(group: GroupDetail): FormValues {
  return {
    name: group.name,
    description: group.description ?? "",
    kind: group.kind,
    category: group.category ?? "",
    colour: group.colour,
    location: group.location ?? "",
    meetingDay: group.meetingDay !== null ? String(group.meetingDay) : "",
    meetingTime: group.meetingTime ?? "",
  };
}

function validate(values: FormValues): FormErrors {
  const errors: FormErrors = {};
  const name = values.name.trim();
  if (name === "") {
    errors.name = "Enter a group name.";
  } else if (name.length > 120) {
    errors.name = "The name must be 120 characters or fewer.";
  }
  if (values.description.trim().length > 2000) {
    errors.description = "Description must be 2000 characters or fewer.";
  }
  if (values.category.trim().length > 60) {
    errors.category = "Category must be 60 characters or fewer.";
  }
  if (values.location.trim().length > 200) {
    errors.location = "Location must be 200 characters or fewer.";
  }
  if (values.meetingTime !== "" && values.meetingDay === "") {
    errors.meetingTime = "Choose a meeting day to set a time.";
  }
  return errors;
}

// A new group has nothing to read: it is ready at once, with no group.
type FormLoad =
  | { state: "loading" }
  | { state: "error" }
  | { state: "gone" }
  | { state: "ready"; group: GroupDetail | null };

function GroupFormModal({
  slug,
  groupId,
  categories,
  onClose,
  onSaved,
}: {
  slug: string;
  // Present when editing: the group is read first, so the form starts from what is saved now.
  groupId: string | null;
  categories: string[];
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const { writesOff, refused } = useWritesOff();
  const say = (failure: Failure) =>
    refused({ status: failure.status ?? 0 }) ?? failureMessage(failure);
  const editing = groupId !== null;
  const [load, setLoad] = useState<FormLoad>(
    editing ? { state: "loading" } : { state: "ready", group: null },
  );
  const [values, setValues] = useState<FormValues>(EMPTY_FORM);
  const [version, setVersion] = useState<string | null>(null);
  const [errors, setErrors] = useState<FormErrors>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [picked, setPicked] = useState<string[]>([]);
  const formId = useId();
  const people = usePeopleSearch(slug, new Set(), !editing);
  const [suggested, setSuggested] = useState(categories);
  const readGeneration = useRef(0);

  const readGroup = useCallback(async () => {
    if (groupId === null) {
      return;
    }
    const mine = ++readGeneration.current;
    setLoad({ state: "loading" });
    const response = await postNoStore("/v1/groups/read", { communitySlug: slug, groupId });
    if (readGeneration.current !== mine) {
      return;
    }
    if (response === "unavailable" || (response.status !== 200 && response.status !== 404)) {
      setLoad({ state: "error" });
      return;
    }
    if (response.status === 404) {
      setLoad({ state: "gone" });
      return;
    }
    const group = parseDetail(await readJson(response));
    if (readGeneration.current !== mine) {
      return;
    }
    if (group === null) {
      setLoad({ state: "error" });
      return;
    }
    setValues(valuesFromDetail(group));
    setVersion(group.updatedAt);
    setStale(false);
    setNotice(null);
    setErrors({});
    setLoad({ state: "ready", group });
  }, [groupId, slug]);

  useEffect(() => {
    if (editing) {
      void readGroup();
    }
  }, [editing, readGroup]);

  // The group page has no list to take this community's categories from, so it asks once.
  useEffect(() => {
    if (categories.length > 0) {
      return;
    }
    let current = true;
    void (async () => {
      const response = await postNoStore("/v1/groups/list", {
        communitySlug: slug,
        status: "all",
        page: 1,
      });
      if (response === "unavailable" || response.status !== 200 || !current) {
        return;
      }
      const parsed = parseListAnswer(await readJson(response));
      if (parsed !== null && current) {
        setSuggested(parsed.categories);
      }
    })();
    return () => {
      current = false;
    };
  }, [categories, slug]);

  function set<K extends keyof FormValues>(key: K, value: FormValues[K]) {
    setValues((current) => ({ ...current, [key]: value }));
    setErrors((current) => ({ ...current, [key]: undefined }));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (writesOff || savingRef.current) {
      return;
    }
    const found = validate(values);
    setErrors(found);
    setNotice(null);
    if (Object.keys(found).length > 0) {
      return;
    }
    const description = values.description.trim();
    const category = values.category.trim();
    const location = values.location.trim();
    const meetingDay = values.meetingDay === "" ? null : Number(values.meetingDay);
    const meetingTime = values.meetingTime === "" ? null : values.meetingTime;

    savingRef.current = true;
    setSaving(true);
    try {
      let outcome: Outcome;
      if (editing) {
        outcome = await write("/v1/groups/update", {
          communitySlug: slug,
          groupId,
          updatedAt: version,
          name: values.name.trim(),
          description: description === "" ? null : description,
          kind: values.kind,
          category: category === "" ? null : category,
          colour: values.colour,
          location: location === "" ? null : location,
          meetingDay,
          meetingTime,
        });
      } else {
        outcome = await write("/v1/groups/create", {
          communitySlug: slug,
          name: values.name.trim(),
          ...(description !== "" ? { description } : {}),
          kind: values.kind,
          ...(category !== "" ? { category } : {}),
          colour: values.colour,
          ...(location !== "" ? { location } : {}),
          ...(meetingDay !== null ? { meetingDay } : {}),
          ...(meetingTime !== null ? { meetingTime } : {}),
          ...(picked.length > 0 ? { memberIds: picked } : {}),
        });
      }
      if (outcome.ok) {
        onSaved(editing ? "Group saved." : "Group created.");
        return;
      }
      if (outcome.status === 409 && outcome.code === "duplicate_name") {
        setErrors({ name: DUPLICATE_ON_FORM });
      } else if (outcome.status === 409 && outcome.code === "stale") {
        setStale(true);
      } else {
        setNotice(say(outcome));
      }
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  const title = editing ? "Edit group" : "Create group";
  const closeDialog = (open: boolean) => {
    if (!open) {
      onClose();
    }
  };

  if (load.state !== "ready") {
    return (
      <Dialog
        open
        onOpenChange={closeDialog}
        title={title}
        footer={
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
        }
      >
        {load.state === "loading" ? <Skeleton /> : null}
        {load.state === "error" ? (
          <Alert variant="destructive" live="assertive">
            <span>{LOAD_FAILED}</span>
            <Button type="button" onClick={() => void readGroup()}>
              Retry
            </Button>
          </Alert>
        ) : null}
        {load.state === "gone" ? <Alert live="polite">Group not found</Alert> : null}
      </Dialog>
    );
  }

  const categoryOptions = suggested.map((entry) => ({ value: entry, label: entry }));

  return (
    <Dialog
      open
      onOpenChange={closeDialog}
      title={title}
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {writesOff ? null : (
            <Button type="submit" form={formId} disabled={saving}>
              {editing ? "Save group" : "Create group"}
            </Button>
          )}
        </>
      }
    >
      {stale ? (
        <Alert live="assertive">
          <span>{STALE_MESSAGE}</span>
          <Button type="button" onClick={() => void readGroup()}>
            Reload
          </Button>
        </Alert>
      ) : null}
      {notice !== null ? (
        <Alert variant="destructive" live="assertive">
          <span>{notice}</span>
        </Alert>
      ) : null}
      <form id={formId} noValidate onSubmit={submit} className="grid gap-4">
        <Field
          label="Name"
          help={NAME_GUIDANCE}
          {...(errors.name !== undefined ? { error: errors.name } : {})}
        >
          <Input value={values.name} onChange={(event) => set("name", event.target.value)} />
        </Field>
        <Field
          label="Description"
          {...(errors.description !== undefined ? { error: errors.description } : {})}
        >
          <Textarea
            value={values.description}
            onChange={(event) => set("description", event.target.value)}
          />
        </Field>
        <Field label="Kind">
          <Select
            value={values.kind}
            onChange={(event) =>
              set("kind", event.target.value === "ministry" ? "ministry" : "group")
            }
          >
            <option value="group">Group</option>
            <option value="ministry">Ministry</option>
          </Select>
        </Field>
        <div className="grid gap-1">
          <Combobox
            label="Category"
            options={categoryOptions}
            value={values.category}
            onChange={(next) => set("category", next)}
            allowCustom
            emptyText="No categories yet. Type one to add it."
          />
          {errors.category !== undefined ? (
            <p className="m-0 text-sm text-destructive-ink">{errors.category}</p>
          ) : null}
        </div>
        <ColourField
          label="Colour"
          value={values.colour}
          onChange={(next) => set("colour", next)}
        />
        <Field
          label="Location"
          {...(errors.location !== undefined ? { error: errors.location } : {})}
        >
          <Input
            value={values.location}
            onChange={(event) => set("location", event.target.value)}
          />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Meeting day">
            <Select
              value={values.meetingDay}
              onChange={(event) => {
                const day = event.target.value;
                setValues((current) => ({
                  ...current,
                  meetingDay: day,
                  meetingTime: day === "" ? "" : current.meetingTime,
                }));
              }}
            >
              <option value="">None</option>
              {DAYS.map((day, index) => (
                <option key={day} value={String(index + 1)}>
                  {day}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="Meeting time"
            {...(errors.meetingTime !== undefined ? { error: errors.meetingTime } : {})}
          >
            <Input
              type="time"
              value={values.meetingTime}
              disabled={values.meetingDay === ""}
              onChange={(event) => set("meetingTime", event.target.value)}
            />
          </Field>
        </div>
        {!editing ? (
          <SearchableList
            label="Members"
            items={people.items}
            selected={picked}
            onChange={setPicked}
            onSearch={(query) => void people.search(query)}
            max={MAX_PICKED}
            loading={people.loading}
            emptyText="No contacts found"
          />
        ) : null}
        {!editing && people.failed ? (
          <Alert variant="destructive" live="polite">
            <span>Could not load contacts. Try again.</span>
          </Alert>
        ) : null}
      </form>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------------------------
// Add members dialog
// ---------------------------------------------------------------------------------------------

function AddMembersModal({
  slug,
  groupId,
  existing,
  canCreateContact,
  childrenVisible,
  onClose,
  onAdded,
}: {
  slug: string;
  groupId: string;
  existing: ReadonlySet<string>;
  canCreateContact: boolean;
  childrenVisible: boolean;
  onClose: () => void;
  onAdded: () => void;
}) {
  const { writesOff, refused } = useWritesOff();
  const say = (failure: Failure) =>
    refused({ status: failure.status ?? 0 }) ?? failureMessage(failure);
  const formId = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  const modeChanged = useRef(false);
  const people = usePeopleSearch(slug, existing, true, childrenVisible);
  const [picked, setPicked] = useState<string[]>([]);
  const [mode, setMode] = useState<"pick" | "create">("pick");
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);

  const [contact, setContact] = useState<ContactFormData>(initialFormData);
  const [contactNotice, setContactNotice] = useState<string | null>(null);

  async function addSelected() {
    if (writesOff || savingRef.current || picked.length === 0) {
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setNotice(null);
    try {
      const outcome = await write("/v1/groups/members/add", {
        communitySlug: slug,
        groupId,
        personIds: picked,
      });
      if (outcome.ok) {
        onAdded();
        return;
      }
      setNotice(say(outcome));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  async function saveContact(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (writesOff || savingRef.current) {
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setContactNotice(null);
    try {
      const body: Record<string, unknown> = {
        communitySlug: slug,
        givenName: contact.givenName.trim(),
        familyName: contact.familyName.trim(),
        source: "manual",
      };
      if (contact.email.trim() !== "") {
        body.email = contact.email.trim();
      }
      if (contact.phone.trim() !== "") {
        body.phone = contact.phone.trim();
      }
      if (contact.dateOfBirth.trim() !== "") {
        body.dateOfBirth = contact.dateOfBirth.trim();
      }
      const outcome = await write("/v1/people/create", body);
      if (!outcome.ok) {
        const words = refused({ status: outcome.status ?? 0 });
        if (words !== null) {
          setContactNotice(words);
          return;
        }
        setContactNotice(
          outcome.status === 409 && outcome.code === "duplicate_deleted"
            ? duplicateDeletedMessage(false)
            : "Unable to save contact",
        );
        return;
      }
      const data = await readJson(outcome.response);
      const personId = isRecord(data) && typeof data.personId === "string" ? data.personId : null;
      if (personId === null) {
        setContactNotice("Unable to save contact");
        return;
      }
      const label = `${contact.givenName.trim()} ${contact.familyName.trim()}`.trim();
      const email = contact.email.trim();
      people.addFound({ id: personId, label, ...(email !== "" ? { hint: email } : {}) });
      setPicked((current) =>
        current.includes(personId) || current.length >= MAX_PICKED
          ? current
          : [...current, personId],
      );
      setContact(initialFormData);
      setMode("pick");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  // The button that switched the view is gone, so focus moves to the first field of the new view
  // and does not drop to the page behind the dialog.
  useEffect(() => {
    if (!modeChanged.current) {
      modeChanged.current = true;
      return;
    }
    bodyRef.current?.querySelector<HTMLElement>("input")?.focus();
  }, [mode]);

  const closeDialog = (open: boolean) => {
    if (!open) {
      onClose();
    }
  };

  if (mode === "create") {
    return (
      <Dialog
        open
        onOpenChange={closeDialog}
        title="Add members"
        footer={
          <>
            <Button type="button" variant="outline" onClick={() => setMode("pick")}>
              Back to results
            </Button>
            {writesOff ? null : (
              <Button type="submit" form={formId} disabled={saving}>
                Save contact
              </Button>
            )}
          </>
        }
      >
        <div ref={bodyRef} className="grid gap-4">
          <h3 className="m-0 text-base font-semibold text-foreground">New contact</h3>
          {contactNotice !== null ? (
            <Alert variant="destructive" live="assertive">
              <span>{contactNotice}</span>
            </Alert>
          ) : null}
          <form id={formId} onSubmit={saveContact} className="grid gap-4">
            <ContactFields prefix="group-new-contact" data={contact} onChange={setContact} />
          </form>
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      onOpenChange={closeDialog}
      title="Add members"
      footer={
        <>
          {canCreateContact && !writesOff ? (
            <Button type="button" variant="outline" onClick={() => setMode("create")}>
              Add New Contact
            </Button>
          ) : null}
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          {writesOff ? null : (
            <Button
              type="button"
              disabled={saving || picked.length === 0}
              onClick={() => void addSelected()}
            >
              Add selected
            </Button>
          )}
        </>
      }
    >
      <div ref={bodyRef} className="grid gap-4">
        {notice !== null ? (
          <Alert variant="destructive" live="assertive">
            <span>{notice}</span>
          </Alert>
        ) : null}
        {people.failed ? (
          <Alert variant="destructive" live="assertive">
            <span>{LOAD_FAILED}</span>
            <Button type="button" onClick={() => void people.search("")}>
              Retry
            </Button>
          </Alert>
        ) : null}
        <SearchableList
          label="Contacts"
          items={people.items}
          selected={picked}
          onChange={setPicked}
          onSearch={(query) => void people.search(query)}
          max={MAX_PICKED}
          loading={people.loading}
          emptyText="No contacts found"
        />
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------------------------
// Guard shared by both screens
// ---------------------------------------------------------------------------------------------

function useGroupsAccess() {
  const { slug, version } = useCommunity();
  const { access } = usePeopleAccess();
  const token = readAccessToken();
  const allowed =
    access.entitlements["groups.basic"] === true && access.permissions["people.view"] === true;
  return {
    token,
    slug,
    version,
    allowed,
    canManage: access.permissions["groups.manage"] === true,
    canExport: access.permissions["groups.export"] === true,
    canCreateContact: access.permissions["people.manage"] === true,
    // Only a Community Admin's add-member picker lists children (pin 54).
    canSeeChildren: access.roles.communityAdmin === true,
    // A group page links an adult row to All Contacts, which needs its own entitlement.
    canViewContacts: access.entitlements["people.directory"] === true,
  };
}

function Refusal({ signedIn }: { signedIn: boolean }) {
  return (
    <>
      <ScreenTitle>Groups</ScreenTitle>
      {signedIn ? (
        <Alert live="polite">Not allowed</Alert>
      ) : (
        <>
          <p>Sign in required</p>
          <Link to="/sign-in">Sign in</Link>
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Groups list
// ---------------------------------------------------------------------------------------------

type ArchiveTarget = { id: string; name: string };
type StatusFilter = "active" | "archived" | "all";

export function GroupsPage() {
  const { token, slug, version, allowed, canManage } = useGroupsAccess();
  const { writesOff, refused } = useWritesOff();
  const say = (failure: Failure) =>
    refused({ status: failure.status ?? 0 }) ?? failureMessage(failure);
  const mayWrite = canManage && !writesOff;

  const [searchDraft, setSearchDraft] = useState("");
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const [status, setStatus] = useState<StatusFilter>("active");
  const [page, setPage] = useState(1);
  const [reloadKey, setReloadKey] = useState(0);

  const [data, setData] = useState<GroupListAnswer | null>(null);
  const [categories, setCategories] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);

  const [creating, setCreating] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<ArchiveTarget | null>(null);
  const lastArchiveTarget = useRef<ArchiveTarget | null>(null);
  const [archivePending, setArchivePending] = useState(false);
  const [archiveError, setArchiveError] = useState<string | undefined>(undefined);

  const generation = useRef(0);

  useEffect(() => {
    if (!allowed || token === null || slug === "") {
      return;
    }
    const mine = ++generation.current;
    setLoading(true);
    setFailed(false);
    void (async () => {
      const response = await postNoStore("/v1/groups/list", {
        communitySlug: slug,
        ...(search !== "" ? { search } : {}),
        ...(category !== "" ? { category } : {}),
        status,
        page,
      });
      if (generation.current !== mine) {
        return;
      }
      setLoading(false);
      if (response === "unavailable" || response.status !== 200) {
        setFailed(true);
        return;
      }
      const parsed = parseListAnswer(await readJson(response));
      if (generation.current !== mine) {
        return;
      }
      if (parsed === null) {
        setFailed(true);
        return;
      }
      setData(parsed);
      setCategories(parsed.categories);
    })();
  }, [allowed, token, slug, version, search, category, status, page, reloadKey]);

  // A different community starts the list again from the top.
  const lastSlug = useRef(slug);
  useEffect(() => {
    if (lastSlug.current === slug) {
      return;
    }
    lastSlug.current = slug;
    setSearchDraft("");
    setSearch("");
    setCategory("");
    setStatus("active");
    setPage(1);
    setData(null);
    setCategories([]);
    setNotice(null);
    setCreating(false);
    setEditId(null);
    setArchiveTarget(null);
  }, [slug]);

  const reload = useCallback(() => setReloadKey((key) => key + 1), []);

  if (token === null || !allowed) {
    return <Refusal signedIn={token !== null} />;
  }

  const hasFilters = search !== "" || category !== "" || status !== "active";
  const pristineEmpty = data !== null && data.items.length === 0 && !hasFilters;
  const hasNext = data !== null && data.page * data.pageSize < data.total;

  function onSearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSearch(searchDraft.trim());
    setPage(1);
  }

  function clearFilters() {
    setSearchDraft("");
    setSearch("");
    setCategory("");
    setStatus("active");
    setPage(1);
  }

  async function restore(group: GroupRow) {
    setNotice(null);
    const outcome = await write("/v1/groups/restore", { communitySlug: slug, groupId: group.id });
    if (outcome.ok) {
      setNotice({ text: `${group.name} restored.`, error: false });
      reload();
    } else {
      setNotice({ text: say(outcome), error: true });
    }
  }

  async function confirmArchive() {
    if (archiveTarget === null || archivePending) {
      return;
    }
    setArchivePending(true);
    setArchiveError(undefined);
    const outcome = await write("/v1/groups/archive", {
      communitySlug: slug,
      groupId: archiveTarget.id,
    });
    setArchivePending(false);
    if (outcome.ok) {
      setNotice({ text: `${archiveTarget.name} archived.`, error: false });
      setArchiveTarget(null);
      reload();
    } else if (refused({ status: outcome.status ?? 0 }) !== null) {
      // The dialog only asks: it closes, and the sentence shows on the page.
      setArchiveTarget(null);
      setNotice({ text: say(outcome), error: true });
    } else {
      setArchiveError(failureMessage(outcome));
    }
  }

  function menuFor(group: GroupRow): DropdownMenuEntry[] {
    if (group.status === "archived") {
      return [{ label: "Restore group", onSelect: () => void restore(group) }];
    }
    return [
      { label: "Edit group", onSelect: () => setEditId(group.id) },
      {
        label: "Archive group",
        destructive: true,
        onSelect: () => {
          const target = { id: group.id, name: group.name };
          lastArchiveTarget.current = target;
          setArchiveError(undefined);
          setArchiveTarget(target);
        },
      },
    ];
  }

  const columns: DataTableColumn<GroupRow>[] = [
    {
      key: "name",
      header: "Name",
      primary: true,
      render: (group) => (
        <span className="inline-flex items-center gap-2">
          <span
            aria-hidden="true"
            className={`size-2.5 shrink-0 rounded-full ${TONE_DOT[group.colour]}`}
          />
          <Link to={`/groups/${group.id}`} className="text-primary-ink underline">
            {group.name}
          </Link>
        </span>
      ),
    },
    { key: "category", header: "Category", render: (group) => group.category ?? <None /> },
    {
      key: "leaders",
      header: "Leaders",
      render: (group) => leaderNames(group.leaders, 3) ?? <None />,
    },
    { key: "members", header: "Members", render: (group) => String(group.memberCount) },
    {
      key: "meeting",
      header: "Meeting",
      render: (group) => meetingText(group.meetingDay, group.meetingTime) ?? <None />,
    },
    { key: "created", header: "Date created", render: (group) => formatDate(group.createdAt) },
    { key: "status", header: "Status", render: (group) => <StatusLabel status={group.status} /> },
    ...(mayWrite
      ? [
          {
            key: "actions",
            header: "Actions",
            srHeader: true,
            render: (group: GroupRow) => (
              <DropdownMenu
                triggerLabel={`Actions for ${group.name}`}
                trigger="Actions"
                items={menuFor(group)}
              />
            ),
          },
        ]
      : []),
  ];

  const counts = data?.counts;
  const archiveShown = archiveTarget ?? lastArchiveTarget.current;

  return (
    <>
      <ScreenTitle>Groups</ScreenTitle>

      {notice !== null ? (
        <Alert variant={notice.error ? "destructive" : "default"} live="polite">
          <span>{notice.text}</span>
        </Alert>
      ) : null}

      <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
        <StatCard
          label="Total Groups"
          value={counts?.totalGroups ?? 0}
          loading={counts === undefined}
        />
        <StatCard
          label="Active Groups"
          value={counts?.activeGroups ?? 0}
          loading={counts === undefined}
        />
        <StatCard
          label="Archived Groups"
          value={counts?.archivedGroups ?? 0}
          loading={counts === undefined}
        />
        <StatCard
          label="Total Members"
          value={counts?.totalMembers ?? 0}
          loading={counts === undefined}
        />
      </div>

      <Panel
        actions={
          mayWrite && !pristineEmpty && data !== null ? (
            <Button type="button" onClick={() => setCreating(true)}>
              Create group
            </Button>
          ) : undefined
        }
        footer={
          data !== null && !failed && (page > 1 || hasNext) ? (
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <div>
                {page > 1 ? (
                  <Button type="button" variant="outline" onClick={() => setPage(page - 1)}>
                    Previous page
                  </Button>
                ) : null}
              </div>
              <Pagination
                cursor={hasNext ? String(page + 1) : null}
                onNext={(next) => setPage(Number(next))}
              />
            </div>
          ) : undefined
        }
      >
        <div className="flex flex-wrap items-end gap-4">
          <FilterBar
            label="Search groups"
            inputId="group-search-input"
            value={searchDraft}
            onValueChange={setSearchDraft}
            onSubmit={onSearchSubmit}
            className="min-w-[200px] flex-1"
          />
          <div className="flex flex-wrap items-end gap-2">
            <Combobox
              label="Category"
              options={[
                { value: "", label: "All categories" },
                ...categories.map((entry) => ({ value: entry, label: entry })),
              ]}
              value={category}
              onChange={(next) => {
                setCategory(next);
                setPage(1);
              }}
            />
            <Field label="Status">
              <Select
                value={status}
                onChange={(event) => {
                  const next = event.target.value;
                  setStatus(next === "archived" ? "archived" : next === "all" ? "all" : "active");
                  setPage(1);
                }}
              >
                <option value="active">Active</option>
                <option value="archived">Archived</option>
                <option value="all">All</option>
              </Select>
            </Field>
          </div>
        </div>

        {failed ? (
          <Alert variant="destructive" live="assertive">
            <span>{LOAD_FAILED}</span>
            <Button type="button" onClick={reload}>
              Retry
            </Button>
          </Alert>
        ) : null}

        {loading && data === null ? <Skeleton /> : null}

        {!failed && data !== null ? (
          data.items.length === 0 ? (
            hasFilters ? (
              <div className="grid justify-items-center gap-2 py-4">
                <EmptyState message="No groups match" />
                <Button type="button" variant="outline" onClick={clearFilters}>
                  Clear filters
                </Button>
              </div>
            ) : (
              <div className="grid justify-items-center gap-2 py-4">
                <EmptyState message="No groups yet" />
                {mayWrite ? (
                  <Button type="button" onClick={() => setCreating(true)}>
                    Create group
                  </Button>
                ) : null}
              </div>
            )
          ) : (
            <DataTable
              aria-label="Groups"
              rowKey={(group) => group.id}
              columns={columns}
              rows={data.items}
            />
          )
        ) : null}
      </Panel>

      {creating ? (
        <GroupFormModal
          slug={slug}
          groupId={null}
          categories={categories}
          onClose={() => setCreating(false)}
          onSaved={(text) => {
            setCreating(false);
            setNotice({ text, error: false });
            reload();
          }}
        />
      ) : null}

      {editId !== null ? (
        <GroupFormModal
          slug={slug}
          groupId={editId}
          categories={categories}
          onClose={() => setEditId(null)}
          onSaved={(text) => {
            setEditId(null);
            setNotice({ text, error: false });
            reload();
          }}
        />
      ) : null}

      <ConfirmDialog
        open={archiveTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setArchiveTarget(null);
            setArchiveError(undefined);
          }
        }}
        title={`Archive ${archiveShown?.name ?? ""}?`}
        description="Its members stay, and nobody can add or remove members until it is restored."
        confirmLabel="Archive group"
        cancelLabel="Cancel"
        onConfirm={() => void confirmArchive()}
        pending={archivePending}
        {...(archiveError !== undefined ? { error: archiveError } : {})}
      />
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// Group page
// ---------------------------------------------------------------------------------------------

type PageLoad =
  | { state: "loading" }
  | { state: "error" }
  | { state: "gone" }
  | { state: "ready"; group: GroupDetail };

type MembersLoad =
  { state: "loading" } | { state: "error" } | { state: "ready"; members: Member[] };

type RemoveTarget = { personId: string; label: string };

export function GroupPage() {
  const { id } = useParams();
  const {
    token,
    slug,
    version,
    allowed,
    canManage,
    canExport,
    canCreateContact,
    canSeeChildren,
    canViewContacts,
  } = useGroupsAccess();
  const { writesOff, refused } = useWritesOff();
  const say = (failure: Failure) =>
    refused({ status: failure.status ?? 0 }) ?? failureMessage(failure);
  const mayWrite = canManage && !writesOff;
  const groupId = id !== undefined && UUID_PATTERN.test(id) ? id : null;

  const [pageLoad, setPageLoad] = useState<PageLoad>({ state: "loading" });
  const [membersLoad, setMembersLoad] = useState<MembersLoad>({ state: "loading" });
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);

  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [archivePending, setArchivePending] = useState(false);
  const [archiveError, setArchiveError] = useState<string | undefined>(undefined);
  const [removeTarget, setRemoveTarget] = useState<RemoveTarget | null>(null);
  const lastRemoveTarget = useRef<RemoveTarget | null>(null);
  const [removePending, setRemovePending] = useState(false);
  const [removeError, setRemoveError] = useState<string | undefined>(undefined);
  const [busyPerson, setBusyPerson] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const groupGeneration = useRef(0);
  const membersGeneration = useRef(0);

  const loadGroup = useCallback(async () => {
    if (groupId === null) {
      return;
    }
    const mine = ++groupGeneration.current;
    const response = await postNoStore("/v1/groups/read", { communitySlug: slug, groupId });
    if (groupGeneration.current !== mine) {
      return;
    }
    if (response !== "unavailable" && response.status === 404) {
      setPageLoad({ state: "gone" });
      return;
    }
    if (response === "unavailable" || response.status !== 200) {
      setPageLoad({ state: "error" });
      return;
    }
    const group = parseDetail(await readJson(response));
    if (groupGeneration.current !== mine) {
      return;
    }
    setPageLoad(group === null ? { state: "error" } : { state: "ready", group });
  }, [groupId, slug]);

  const loadMembers = useCallback(async () => {
    if (groupId === null) {
      return;
    }
    const mine = ++membersGeneration.current;
    const response = await postNoStore("/v1/groups/members/list", {
      communitySlug: slug,
      groupId,
    });
    if (membersGeneration.current !== mine) {
      return;
    }
    if (response !== "unavailable" && response.status === 404) {
      // The group page says the group is gone; the members have nothing to add.
      setMembersLoad({ state: "ready", members: [] });
      return;
    }
    if (response === "unavailable" || response.status !== 200) {
      setMembersLoad({ state: "error" });
      return;
    }
    const members = parseMembers(await readJson(response));
    if (membersGeneration.current !== mine) {
      return;
    }
    setMembersLoad(members === null ? { state: "error" } : { state: "ready", members });
  }, [groupId, slug]);

  const loadAll = useCallback(() => {
    setPageLoad({ state: "loading" });
    setMembersLoad({ state: "loading" });
    void loadGroup();
    void loadMembers();
  }, [loadGroup, loadMembers]);

  useEffect(() => {
    if (!allowed || token === null || slug === "" || groupId === null) {
      return;
    }
    loadAll();
  }, [allowed, token, slug, version, groupId, loadAll]);

  if (token === null || !allowed) {
    return <Refusal signedIn={token !== null} />;
  }

  if (groupId === null) {
    return <GroupGone />;
  }

  if (pageLoad.state === "gone") {
    return <GroupGone />;
  }

  const group = pageLoad.state === "ready" ? pageLoad.group : null;
  const archived = group?.status === "archived";
  const members = membersLoad.state === "ready" ? membersLoad.members : null;
  const memberControls = mayWrite && group !== null && !archived;

  async function changeRole(member: Extract<Member, { kind: "adult" }>) {
    if (busyPerson !== null) {
      return;
    }
    setBusyPerson(member.personId);
    setNotice(null);
    const outcome = await write("/v1/groups/members/role", {
      communitySlug: slug,
      groupId,
      personId: member.personId,
      role: member.role === "leader" ? "member" : "leader",
    });
    setBusyPerson(null);
    if (outcome.ok) {
      void loadMembers();
      void loadGroup();
    } else {
      setNotice({ text: say(outcome), error: true });
    }
  }

  async function confirmRemove() {
    if (removeTarget === null || removePending) {
      return;
    }
    setRemovePending(true);
    setRemoveError(undefined);
    const outcome = await write("/v1/groups/members/remove", {
      communitySlug: slug,
      groupId,
      personId: removeTarget.personId,
    });
    setRemovePending(false);
    if (outcome.ok) {
      setRemoveTarget(null);
      void loadMembers();
      void loadGroup();
    } else if (refused({ status: outcome.status ?? 0 }) !== null) {
      setRemoveTarget(null);
      setNotice({ text: say(outcome), error: true });
    } else {
      setRemoveError(failureMessage(outcome));
    }
  }

  async function confirmArchive() {
    if (archivePending) {
      return;
    }
    setArchivePending(true);
    setArchiveError(undefined);
    const outcome = await write("/v1/groups/archive", { communitySlug: slug, groupId });
    setArchivePending(false);
    if (outcome.ok) {
      setArchiving(false);
      setNotice({ text: "Group archived.", error: false });
      loadAll();
    } else if (refused({ status: outcome.status ?? 0 }) !== null) {
      setArchiving(false);
      setNotice({ text: say(outcome), error: true });
    } else {
      setArchiveError(failureMessage(outcome));
    }
  }

  async function restore() {
    setNotice(null);
    const outcome = await write("/v1/groups/restore", { communitySlug: slug, groupId });
    if (outcome.ok) {
      setNotice({ text: "Group restored.", error: false });
      loadAll();
    } else {
      setNotice({ text: say(outcome), error: true });
    }
  }

  async function exportCsv() {
    if (exporting) {
      return;
    }
    setExporting(true);
    setNotice(null);
    try {
      const response = await postNoStore("/v1/groups/export", { communitySlug: slug, groupId });
      if (response === "unavailable" || response.status !== 200) {
        setNotice({ text: "Could not export. Try again.", error: true });
        return;
      }
      // The file is made from the answer in memory: no address carries a name or an id of a person.
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "group-members.csv";
      link.style.display = "none";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 100);
    } catch {
      setNotice({ text: "Could not export. Try again.", error: true });
    } finally {
      setExporting(false);
    }
  }

  const memberColumns: DataTableColumn<Member>[] = [
    {
      key: "name",
      header: "Name",
      primary: true,
      render: (member) => memberLabel(member),
    },
    {
      key: "email",
      header: "Email",
      render: (member) => (member.kind === "adult" ? (member.email ?? <None />) : null),
    },
    {
      key: "phone",
      header: "Phone",
      render: (member) => (member.kind === "adult" ? (member.phone ?? <None />) : null),
    },
    {
      key: "role",
      header: "Role",
      render: (member) =>
        member.kind === "adult" ? (member.role === "leader" ? "Leader" : "Member") : null,
    },
    {
      key: "added",
      header: "Date added",
      render: (member) => (member.kind === "adult" ? formatDate(member.addedAt) : null),
    },
    ...(canViewContacts
      ? [
          {
            key: "contact",
            header: "Contact",
            srHeader: true,
            // An adult only: a child has no contact page to open (ADR 0017).
            render: (member: Member) =>
              member.kind === "adult" ? (
                <Link
                  to={`/contacts?person=${member.personId}`}
                  aria-label={`View contact ${memberLabel(member)}`}
                  className="text-primary-ink underline"
                >
                  View contact
                </Link>
              ) : null,
          },
        ]
      : []),
    ...(memberControls
      ? [
          {
            key: "actions",
            header: "Actions",
            srHeader: true,
            render: (member: Member) => (
              <span className="flex flex-wrap gap-2">
                {member.kind === "adult" ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busyPerson === member.personId}
                    aria-label={`${member.role === "leader" ? "Make member" : "Make leader"} ${memberLabel(member)}`}
                    onClick={() => void changeRole(member)}
                  >
                    {member.role === "leader" ? "Make member" : "Make leader"}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={`Remove ${memberLabel(member)}`}
                  onClick={() => {
                    const target = { personId: member.personId, label: memberLabel(member) };
                    lastRemoveTarget.current = target;
                    setRemoveError(undefined);
                    setRemoveTarget(target);
                  }}
                >
                  Remove
                </Button>
              </span>
            ),
          },
        ]
      : []),
  ];

  const removeShown = removeTarget ?? lastRemoveTarget.current;
  const existingIds = new Set((members ?? []).map((member) => member.personId));

  return (
    <>
      <ScreenTitle>Groups</ScreenTitle>
      <p className="m-0">
        <Link to="/groups" className="text-primary-ink underline">
          Back to Groups
        </Link>
      </p>

      {notice !== null ? (
        <Alert variant={notice.error ? "destructive" : "default"} live="polite">
          <span>{notice.text}</span>
        </Alert>
      ) : null}

      {pageLoad.state === "loading" ? <Skeleton /> : null}

      {pageLoad.state === "error" ? (
        <Alert variant="destructive" live="assertive">
          <span>{LOAD_FAILED}</span>
          <Button type="button" onClick={loadAll}>
            Retry
          </Button>
        </Alert>
      ) : null}

      {group !== null ? (
        <Panel
          title={group.name}
          level={2}
          actions={
            mayWrite ? (
              <>
                {!archived ? (
                  <Button type="button" variant="outline" onClick={() => setEditing(true)}>
                    Edit group
                  </Button>
                ) : null}
                {archived ? (
                  <Button type="button" onClick={() => void restore()}>
                    Restore group
                  </Button>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => {
                      setArchiveError(undefined);
                      setArchiving(true);
                    }}
                  >
                    Archive group
                  </Button>
                )}
              </>
            ) : undefined
          }
        >
          <div className="flex flex-wrap items-center gap-2">
            <StatusLabel status={group.status} />
            <StatusBadge tone="neutral">
              {group.kind === "ministry" ? "Ministry" : "Group"}
            </StatusBadge>
            <ColourChip colour={group.colour} />
          </div>
          {group.description !== null && group.description !== "" ? (
            <p className="m-0">{group.description}</p>
          ) : null}
          <DescriptionList
            items={[
              { term: "Category", value: group.category ?? <None /> },
              { term: "Location", value: group.location ?? <None /> },
              {
                term: "Meeting",
                value: meetingText(group.meetingDay, group.meetingTime) ?? <None />,
              },
              { term: "Leaders", value: leaderNames(group.leaders, null) ?? <None /> },
            ]}
          />
        </Panel>
      ) : null}

      <Panel
        title="Members"
        level={2}
        actions={
          group !== null ? (
            <>
              {memberControls ? (
                <Button type="button" onClick={() => setAdding(true)}>
                  Add members
                </Button>
              ) : null}
              {canExport ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={exporting}
                  onClick={() => void exportCsv()}
                >
                  Export CSV
                </Button>
              ) : null}
            </>
          ) : undefined
        }
      >
        {archived ? <p className="m-0 text-muted-foreground">Restore to change members</p> : null}

        {membersLoad.state === "loading" ? <Skeleton /> : null}

        {membersLoad.state === "error" ? (
          <Alert variant="destructive" live="assertive">
            <span>{LOAD_FAILED}</span>
            <Button type="button" onClick={() => void loadMembers()}>
              Retry
            </Button>
          </Alert>
        ) : null}

        {members !== null ? (
          members.length === 0 ? (
            <EmptyState message="No members yet" />
          ) : (
            <DataTable
              aria-label="Members"
              rowKey={(member) => member.personId}
              columns={memberColumns}
              rows={members}
            />
          )
        ) : null}
      </Panel>

      {editing ? (
        <GroupFormModal
          slug={slug}
          groupId={groupId}
          categories={[]}
          onClose={() => setEditing(false)}
          onSaved={(text) => {
            setEditing(false);
            setNotice({ text, error: false });
            loadAll();
          }}
        />
      ) : null}

      {adding ? (
        <AddMembersModal
          slug={slug}
          groupId={groupId}
          existing={existingIds}
          canCreateContact={canCreateContact}
          childrenVisible={canSeeChildren}
          onClose={() => setAdding(false)}
          onAdded={() => {
            setAdding(false);
            void loadMembers();
            void loadGroup();
          }}
        />
      ) : null}

      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRemoveTarget(null);
            setRemoveError(undefined);
          }
        }}
        title={`Remove ${removeShown?.label ?? ""} from this group?`}
        description="They stay in your contacts, and can be added to the group again."
        confirmLabel="Remove from group"
        cancelLabel="Cancel"
        tone="danger"
        onConfirm={() => void confirmRemove()}
        pending={removePending}
        {...(removeError !== undefined ? { error: removeError } : {})}
      />

      <ConfirmDialog
        open={archiving}
        onOpenChange={(open) => {
          if (!open) {
            setArchiving(false);
            setArchiveError(undefined);
          }
        }}
        title={`Archive ${group?.name ?? "this group"}?`}
        description="Its members stay, and nobody can add or remove members until it is restored."
        confirmLabel="Archive group"
        cancelLabel="Cancel"
        onConfirm={() => void confirmArchive()}
        pending={archivePending}
        {...(archiveError !== undefined ? { error: archiveError } : {})}
      />
    </>
  );
}

function GroupGone() {
  return (
    <>
      <ScreenTitle>Groups</ScreenTitle>
      <Alert live="polite">
        <span>Group not found</span>
      </Alert>
      <p className="m-0">
        <Link to="/groups" className="text-primary-ink underline">
          Back to Groups
        </Link>
      </p>
    </>
  );
}
