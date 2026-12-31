import { Alert, Panel, Skeleton, StatusBadge } from "@community-hub/ui";
import { useEffect, useState } from "react";

import { formatMoment } from "./broadcasts-api";
import { useCommunity } from "./community";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";
import { failureText, getWebsite, type Website } from "./website-api";

// Website & CMS: a community's website and where it is. The Community Hub team builds it, so
// nothing is made or removed here.

const TEXT = {
  title: "Website & CMS",
  permission: "You do not have access to this page.",
  plan: "Website & CMS is not included in your plan. Upgrade your plan to use Website & CMS.",
  community: "Choose a community to see its website.",
  notSetUp: "Websites aren't set up yet.",
  none: "Your website is coming soon. It will show here when it's ready.",
  heading: "Your website",
  readyBadge: "Not published yet",
  ready: "The website is built. Nobody else can see it until it is published.",
  publicBadge: "Public",
  suspendedBadge: "Suspended",
  suspended: "This website is suspended. Contact support.",
} as const;

export function WebsitePage() {
  const { access } = usePeopleAccess();
  const { slug, version } = useCommunity();
  const allowed =
    access.permissions["website.manage"] === true || access.permissions["website.edit"] === true;
  return (
    <div className="flex flex-col gap-6">
      <ScreenTitle>{TEXT.title}</ScreenTitle>
      {!allowed ? (
        <p>{TEXT.permission}</p>
      ) : access.entitlements["website.jellycube"] !== true ? (
        <Alert variant="warning">{TEXT.plan}</Alert>
      ) : slug === "" ? (
        <p>{TEXT.community}</p>
      ) : (
        // Another community starts again from nothing.
        <CommunityWebsite key={`${slug}|${String(version)}`} slug={slug} />
      )}
    </div>
  );
}

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly text: string }
  | { readonly kind: "ready"; readonly website: Website };

function CommunityWebsite({ slug }: { slug: string }) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });

  useEffect(() => {
    let current = true;
    void (async () => {
      const outcome = await getWebsite(slug, () => current);
      if (outcome.kind !== "stale") {
        setLoad(
          outcome.kind === "ok"
            ? { kind: "ready", website: outcome.data }
            : { kind: "error", text: failureText(outcome) },
        );
      }
    })();
    return () => {
      current = false;
    };
  }, [slug]);

  switch (load.kind) {
    case "loading":
      return (
        <div role="status" aria-label="Loading the website">
          <Skeleton />
        </div>
      );
    case "error":
      return <Alert variant="destructive">{load.text}</Alert>;
    case "ready":
      return <WebsitePanel website={load.website} />;
  }
}

function WebsitePanel({ website }: { website: Website }) {
  const { state, address, publishedAt } = website;
  if (state === "not_set_up" || state === "none") {
    return <p className="m-0">{state === "none" ? TEXT.none : TEXT.notSetUp}</p>;
  }
  const isPublic = state === "ready" && publishedAt !== null;
  return (
    <Panel
      title={TEXT.heading}
      actions={
        state === "suspended" ? (
          <StatusBadge tone="danger">{TEXT.suspendedBadge}</StatusBadge>
        ) : isPublic ? (
          <StatusBadge tone="success">{TEXT.publicBadge}</StatusBadge>
        ) : (
          <StatusBadge tone="neutral">{TEXT.readyBadge}</StatusBadge>
        )
      }
    >
      <div className="grid gap-3">
        {address === null ? null : isPublic && address.startsWith("https://") ? (
          <a
            href={address}
            target="_blank"
            rel="noopener noreferrer"
            className="justify-self-start break-all text-primary-ink underline underline-offset-4"
          >
            {address}
          </a>
        ) : (
          <span className="break-all font-medium">{address}</span>
        )}
        <p className="m-0 text-sm text-muted-foreground">
          {state === "suspended"
            ? TEXT.suspended
            : isPublic
              ? `Last published ${formatMoment(publishedAt, Intl.DateTimeFormat().resolvedOptions().timeZone, "long")}.`
              : TEXT.ready}
        </p>
      </div>
    </Panel>
  );
}
