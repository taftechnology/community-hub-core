import type { ContactNewsletterResponse } from "@community-hub/contracts/newsletter";
import { useEffect, useState } from "react";

import { post } from "./api";

// Contact Details: whether an adult confirmed the newsletter, and whether they unsubscribed. When
// it can't be read, nothing is shown and the rest of the page carries on.

function isStatus(value: unknown): value is ContactNewsletterResponse {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const { newsletterConfirmedAt, unsubscribed } = value as Record<string, unknown>;
  return (
    (newsletterConfirmedAt === null || typeof newsletterConfirmedAt === "string") &&
    typeof unsubscribed === "boolean"
  );
}

function day(instant: string): string {
  return new Intl.DateTimeFormat("en-AU", {
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(new Date(instant));
}

export function NewsletterStatus({
  communitySlug,
  personId,
}: {
  communitySlug: string;
  personId: string;
}) {
  const key = `${communitySlug}|${personId}`;
  const [read, setRead] = useState<{
    key: string;
    status: ContactNewsletterResponse;
  } | null>(null);

  useEffect(() => {
    let current = true;
    void (async () => {
      const response = await post("/v1/newsletter/contact-status", { communitySlug, personId });
      if (response === "unavailable" || response.status !== 200) {
        return;
      }
      const value: unknown = await response.json().catch(() => null);
      if (current && isStatus(value)) {
        setRead({ key, status: value });
      }
    })();
    return () => {
      current = false;
    };
  }, [communitySlug, personId, key]);

  const status = read !== null && read.key === key ? read.status : null;
  if (status === null || (status.newsletterConfirmedAt === null && !status.unsubscribed)) {
    return null;
  }
  return (
    <div className="grid gap-1 text-sm text-foreground">
      {status.newsletterConfirmedAt !== null ? (
        <p className="m-0">{`Newsletter: confirmed ${day(status.newsletterConfirmedAt)}`}</p>
      ) : null}
      {status.unsubscribed ? <p className="m-0">Unsubscribed from emails</p> : null}
    </div>
  );
}
