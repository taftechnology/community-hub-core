import type { PersonFamilyResponse } from "@community-hub/contracts/people";
import { Alert, Button, Skeleton } from "@community-hub/ui";
import { useCallback, useEffect, useRef, useState } from "react";

import { post } from "./api";

// Contact Details: the family an adult contact is in. It loads on its own, so the rest of the page
// doesn't wait for it. Drawn only for staff who may see family names, so nobody else asks.

const FAILED = "The family could not be loaded.";
export const FAMILY_NOTES_LINE = "Notes about the whole family are on the family's page.";

function isFamily(value: unknown): value is PersonFamilyResponse {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const { family } = value as Record<string, unknown>;
  if (family === null) {
    return true;
  }
  if (typeof family !== "object") {
    return false;
  }
  const { label } = family as Record<string, unknown>;
  return label === null || typeof label === "string";
}

function sentence(family: PersonFamilyResponse["family"]): string {
  if (family === null) {
    return "Not in a family";
  }
  return family.label === null ? "Member in a family without a name" : `Member in ${family.label}`;
}

type Load = { key: string } & (
  { state: "error" } | { state: "ready"; family: PersonFamilyResponse["family"] }
);

export function FamilyLine({
  communitySlug,
  personId,
  notesElsewhere = false,
}: {
  communitySlug: string;
  personId: string;
  // Said to someone who may read pastoral notes, when the contact is in a family.
  notesElsewhere?: boolean;
}) {
  const key = `${communitySlug}|${personId}`;
  const [read, setRead] = useState<Load | null>(null);
  const generation = useRef(0);
  const line = useRef<HTMLDivElement>(null);

  const readFamily = useCallback(async () => {
    const mine = ++generation.current;
    setRead(null);
    const response = await post("/v1/people/family", { communitySlug, personId });
    const value: unknown =
      response !== "unavailable" && response.status === 200
        ? await response.json().catch(() => null)
        : null;
    if (mine !== generation.current) {
      return;
    }
    setRead(
      isFamily(value) ? { key, state: "ready", family: value.family } : { key, state: "error" },
    );
  }, [communitySlug, personId, key]);

  useEffect(() => {
    void readFamily();
    return () => {
      generation.current += 1;
    };
  }, [readFamily]);

  // The Retry button goes while the family is read again, so the line takes the focus.
  function retry() {
    line.current?.focus();
    void readFamily();
  }

  const current = read !== null && read.key === key ? read : null;

  return (
    <div ref={line} tabIndex={-1} data-family-line="" className="min-w-0 text-sm text-foreground">
      {current === null ? (
        <>
          <Skeleton className="h-5 w-48 max-w-full" />
          <span className="sr-only">Loading family...</span>
        </>
      ) : current.state === "error" ? (
        <Alert variant="destructive" live="assertive">
          <span>{FAILED}</span>
          <Button type="button" onClick={retry}>
            Retry
          </Button>
        </Alert>
      ) : (
        <>
          <p className="m-0 [overflow-wrap:anywhere]">{sentence(current.family)}</p>
          {notesElsewhere && current.family !== null ? (
            <p className="m-0 text-muted-foreground">{FAMILY_NOTES_LINE}</p>
          ) : null}
        </>
      )}
    </div>
  );
}
