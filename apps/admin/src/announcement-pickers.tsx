import { Alert, SearchableList } from "@community-hub/ui";
import type { AnnouncementChoice } from "@community-hub/contracts/announcements";
import {
  ANNOUNCEMENT_MAX_CONTACTS,
  ANNOUNCEMENT_MAX_GROUPS,
} from "@community-hub/contracts/announcements";
import { useCallback, useEffect, useRef, useState } from "react";

import { post } from "./api";
import { searchAdultContacts } from "./events-api";

// The two pickers of the email and notification sections. A chosen contact or group that can no longer
// be named stays in the list, so it can be seen and removed. Contacts are adults only.

const NO_CONTACT = "No longer a contact";
const NO_GROUP = "No longer available";
/** Active groups are read a page at a time; this many pages is far past any community. */
const MAX_GROUP_PAGES = 40;

interface Item {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
}

export interface PickerProps {
  readonly communitySlug: string;
  /** The list's name, when "Contacts" or "Groups" alone would not tell two lists apart. */
  readonly label?: string;
  readonly chosen: readonly AnnouncementChoice[];
  readonly onChange: (chosen: AnnouncementChoice[]) => void;
}

// The new choice, in the order it was made, keeping the names already known.
function chosenFrom(
  ids: readonly string[],
  chosen: readonly AnnouncementChoice[],
  found: readonly Item[],
): AnnouncementChoice[] {
  return ids.map(
    (id) =>
      chosen.find((choice) => choice.id === id) ?? {
        id,
        label: found.find((item) => item.id === id)?.label ?? null,
      },
  );
}

export function ContactPicker({
  communitySlug,
  label = "Contacts",
  chosen,
  onChange,
}: PickerProps) {
  const [found, setFound] = useState<readonly Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);

  const search = useCallback(
    async (term: string) => {
      const mine = ++generation.current;
      setLoading(true);
      const outcome = await searchAdultContacts(
        communitySlug,
        term,
        () => generation.current === mine,
      );
      if (outcome.kind === "stale") {
        return;
      }
      setLoading(false);
      setFailed(outcome.kind !== "ok");
      if (outcome.kind === "ok") {
        setFound(
          outcome.data.map((contact) => ({
            id: contact.id,
            label: contact.name,
            ...(contact.email !== null ? { hint: contact.email } : {}),
          })),
        );
      }
    },
    [communitySlug],
  );

  useEffect(() => {
    void search("");
    return () => {
      generation.current += 1;
    };
  }, [search]);

  const listed: Item[] = chosen.map(
    (choice) =>
      found.find((item) => item.id === choice.id) ?? {
        id: choice.id,
        label: choice.label ?? NO_CONTACT,
      },
  );
  const items = [...listed, ...found.filter((item) => !chosen.some((c) => c.id === item.id))];

  return (
    <>
      {failed ? <Alert variant="warning">Your contacts could not be loaded.</Alert> : null}
      <SearchableList
        label={label}
        items={items}
        selected={chosen.map((choice) => choice.id)}
        onChange={(ids) => {
          onChange(chosenFrom(ids, chosen, found));
        }}
        onSearch={(term) => void search(term)}
        max={ANNOUNCEMENT_MAX_CONTACTS}
        loading={loading && items.length === 0}
        emptyText="No contacts found"
      />
    </>
  );
}

function groupsOf(value: unknown): { items: Item[]; total: number } | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const { items, total } = value as { items?: unknown; total?: unknown };
  if (!Array.isArray(items) || typeof total !== "number") {
    return null;
  }
  const groups: Item[] = [];
  for (const item of items as unknown[]) {
    const { id, name } = (item ?? {}) as { id?: unknown; name?: unknown };
    if (typeof id !== "string" || typeof name !== "string") {
      return null;
    }
    groups.push({ id, label: name });
  }
  return { items: groups, total };
}

export function GroupPicker({ communitySlug, label = "Groups", chosen, onChange }: PickerProps) {
  const [groups, setGroups] = useState<readonly Item[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    void (async () => {
      const all: Item[] = [];
      for (let page = 1; page <= MAX_GROUP_PAGES; page += 1) {
        const response = await post("/v1/groups/list", { communitySlug, status: "active", page });
        const parsed =
          response === "unavailable" || response.status !== 200
            ? null
            : groupsOf(await response.json().catch(() => null));
        if (!current) {
          return;
        }
        if (parsed === null) {
          setFailed(true);
          setGroups([]);
          return;
        }
        all.push(...parsed.items);
        if (parsed.items.length === 0 || all.length >= parsed.total) {
          break;
        }
      }
      setGroups(all);
    })();
    return () => {
      current = false;
    };
  }, [communitySlug]);

  const found = groups ?? [];
  const gone = chosen
    .filter((choice) => !found.some((item) => item.id === choice.id))
    .map((choice) => ({ id: choice.id, label: choice.label ?? NO_GROUP }));

  return (
    <>
      {failed ? <Alert variant="warning">Your groups could not be loaded.</Alert> : null}
      <SearchableList
        label={label}
        items={groups === null ? [] : [...gone, ...found]}
        selected={chosen.map((choice) => choice.id)}
        onChange={(ids) => {
          onChange(chosenFrom(ids, chosen, found));
        }}
        max={ANNOUNCEMENT_MAX_GROUPS}
        loading={groups === null}
        emptyText="No groups yet"
      />
    </>
  );
}
