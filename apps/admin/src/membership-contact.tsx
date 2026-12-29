import { Alert, Button, SearchableList, type SearchableListItem } from "@community-hub/ui";
import { useCallback, useEffect, useRef, useState } from "react";

import { post } from "./api";
import { ContactFields, initialFormData } from "./contact-fields";
import { duplicateDeletedMessage, readErrorCode } from "./duplicate-deleted";
import { isUnder18OnSydneyDate } from "./sydney-age";

// Choosing the member: an adult contact, as when adding someone to a group, or a new contact first.

const TEXT = {
  searchFailed: "Could not load contacts. Try again.",
  saveFailed: "The contact could not be saved. Try again.",
  // Only an adult can hold what a new adult contact collides with.
  duplicate: "A contact with this email or phone already exists. Go back and choose them.",
  offline: "You seem to be offline. Check your connection and try again.",
  names: "Enter the given name and family name.",
  underAge: "Members must be 18 or over. A person under 18 can't be added here.",
} as const;

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const data: unknown = await response.json();
    return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

export interface ChosenContact {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
}

/** The adults the people list answers. A child is never offered. */
function useAdults(slug: string) {
  const [items, setItems] = useState<SearchableListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);

  const search = useCallback(
    async (term: string) => {
      const mine = ++generation.current;
      setLoading(true);
      setFailed(false);
      const words = term.trim();
      const response = await post("/v1/people/list", {
        communitySlug: slug,
        kind: "adults",
        ...(words === "" ? {} : { search: words.slice(0, 100) }),
      });
      if (generation.current !== mine) {
        return;
      }
      const data =
        response === "unavailable" || response.status !== 200 ? null : await readJson(response);
      if (generation.current !== mine) {
        return;
      }
      setLoading(false);
      if (data === null || !Array.isArray(data.items)) {
        setFailed(true);
        return;
      }
      const found: SearchableListItem[] = [];
      for (const entry of data.items as Record<string, unknown>[]) {
        if (typeof entry.id !== "string" || entry.isMinor === true) {
          continue;
        }
        const email = text(entry.email);
        found.push({
          id: entry.id,
          label: `${text(entry.givenName)} ${text(entry.familyName)}`.trim(),
          ...(email === "" ? {} : { hint: email }),
        });
      }
      setItems(found);
    },
    [slug],
  );

  useEffect(() => {
    void search("");
    return () => {
      generation.current += 1;
    };
  }, [search]);

  return { items, loading, failed, search };
}

export function ContactChooser({
  slug,
  chosen,
  onChoose,
  onNewContact,
}: {
  readonly slug: string;
  readonly chosen: ChosenContact | null;
  readonly onChoose: (contact: ChosenContact | null) => void;
  /** Absent for staff who can't add contacts. */
  readonly onNewContact?: () => void;
}) {
  const people = useAdults(slug);
  // The chosen contact stays in the list when a later search leaves it out.
  const items =
    chosen === null || people.items.some((item) => item.id === chosen.id)
      ? people.items
      : [chosen, ...people.items];
  return (
    <div className="grid justify-items-stretch gap-2">
      <SearchableList
        label="Contact"
        items={items}
        selected={chosen === null ? [] : [chosen.id]}
        onChange={(selected) => {
          // One contact: the newest choice replaces the last one.
          const next = selected.find((id) => id !== chosen?.id);
          onChoose(items.find((item) => item.id === next) ?? null);
        }}
        onSearch={(query) => void people.search(query)}
        loading={people.loading}
        emptyText="No contacts found"
      />
      {people.failed ? (
        <Alert variant="destructive" live="polite">
          {TEXT.searchFailed}
        </Alert>
      ) : null}
      {onNewContact === undefined ? null : (
        <div>
          <Button type="button" variant="outline" onClick={onNewContact}>
            New contact
          </Button>
        </div>
      )}
    </div>
  );
}

/** A new adult contact, saved before the membership. */
export function NewContactForm({
  slug,
  formId,
  onSaving,
  onSaved,
}: {
  readonly slug: string;
  readonly formId: string;
  readonly onSaving: (saving: boolean) => void;
  readonly onSaved: (contact: ChosenContact) => void;
}) {
  const [data, setData] = useState(initialFormData);
  const [problem, setProblem] = useState<string | null>(null);
  const inFlight = useRef(false);
  const alive = useRef(true);
  const form = useRef<HTMLFormElement>(null);

  useEffect(() => {
    alive.current = true;
    form.current?.querySelector("input")?.focus();
    return () => {
      alive.current = false;
    };
  }, []);

  async function save() {
    if (inFlight.current) {
      return;
    }
    const given = data.givenName.trim();
    const family = data.familyName.trim();
    const wrong =
      given === "" || family === ""
        ? TEXT.names
        : data.dateOfBirth !== "" && isUnder18OnSydneyDate(data.dateOfBirth, new Date())
          ? TEXT.underAge
          : null;
    setProblem(wrong);
    if (wrong !== null) {
      return;
    }
    inFlight.current = true;
    onSaving(true);
    const email = data.email.trim();
    const phone = data.phone.trim();
    const response = await post("/v1/people/create", {
      communitySlug: slug,
      givenName: given,
      familyName: family,
      source: "manual",
      ...(email === "" ? {} : { email }),
      ...(phone === "" ? {} : { phone }),
      ...(data.dateOfBirth === "" ? {} : { dateOfBirth: data.dateOfBirth }),
    });
    const ok = response !== "unavailable" && response.status === 201;
    const personId = ok ? text((await readJson(response))?.personId) : "";
    const code = !ok && response !== "unavailable" ? await readErrorCode(response) : null;
    // An email or phone already in use is the 409 that has no code.
    const taken = response !== "unavailable" && response.status === 409 && code === null;
    if (!alive.current) {
      return;
    }
    inFlight.current = false;
    onSaving(false);
    if (personId === "") {
      setProblem(
        response === "unavailable"
          ? TEXT.offline
          : code === "duplicate_deleted"
            ? duplicateDeletedMessage(false)
            : taken
              ? TEXT.duplicate
              : TEXT.saveFailed,
      );
      return;
    }
    onSaved({
      id: personId,
      label: `${given} ${family}`,
      ...(email === "" ? {} : { hint: email }),
    });
  }

  return (
    <div className="grid gap-4">
      {problem !== null ? (
        <Alert variant="destructive" role="alert">
          {problem}
        </Alert>
      ) : null}
      <form
        ref={form}
        id={formId}
        noValidate
        className="grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <ContactFields
          prefix="member-new-contact"
          data={data}
          onChange={(next) => {
            setData(next);
            setProblem(null);
          }}
        />
      </form>
    </div>
  );
}
