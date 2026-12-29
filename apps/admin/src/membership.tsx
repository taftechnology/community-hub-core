import { Alert, ConfirmDialog, Tabs } from "@community-hub/ui";
import { useEffect, useRef, useState } from "react";
import { useBlocker } from "react-router";

import { useCommunity } from "./community";
import { MESSAGES } from "./membership-api";
import { EmailsTab } from "./membership-emails";
import { MembersTab } from "./membership-members";
import { PlansTab } from "./membership-plans";
import { TemplatesTab } from "./membership-templates";
import { useMembershipWrites } from "./membership-writes";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";

const TEXT = {
  permission: "You do not have access to this page.",
  plan: "Membership is not included in your plan. Upgrade your plan to use Membership.",
} as const;

const TABS = [
  { value: "members", label: "Members" },
  { value: "plans", label: "Plans" },
  { value: "emails", label: "Emails" },
  { value: "templates", label: "Email templates" },
];

export function MembershipPage() {
  const { access } = usePeopleAccess();
  const { slug, version } = useCommunity();
  const refusal =
    access.permissions["membership.manage"] !== true ? (
      <p>{TEXT.permission}</p>
    ) : access.entitlements["module.membership"] !== true ? (
      <Alert variant="warning">{TEXT.plan}</Alert>
    ) : slug === "" ? (
      <p>Choose a community to see its members.</p>
    ) : null;

  if (refusal !== null) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>Membership</ScreenTitle>
        {refusal}
      </div>
    );
  }
  // Another community starts again from nothing, and an answer for the old one is dropped with it.
  return <Membership key={`${slug}|${String(version)}`} slug={slug} />;
}

function Membership({ slug }: { slug: string }) {
  const writes = useMembershipWrites();
  const [tab, setTab] = useState("members");
  const [viewing, setViewing] = useState(false);
  const [zone, setZone] = useState<string | null>(null);
  const [unsaved, setUnsaved] = useState(false);
  /** The tab asked for while there are unsaved changes. */
  const [leaving, setLeaving] = useState<string | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  // Leaving the screen or closing the tab with changes asks first. The side menu's own link back
  // here keeps them, so it isn't asked about.
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      unsaved && currentLocation.pathname !== nextLocation.pathname,
  );
  useEffect(() => {
    if (!unsaved) {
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
  }, [unsaved]);
  return (
    <div className="flex flex-col gap-6">
      <ScreenTitle ref={title}>Membership</ScreenTitle>
      {writes.readOnly ? <Alert variant="warning">{MESSAGES.readOnly}</Alert> : null}
      {viewing ? null : (
        <Tabs
          label="Membership sections"
          items={TABS}
          value={tab}
          onValueChange={(next) => {
            if (unsaved && next !== tab) {
              setLeaving(next);
            } else {
              setTab(next);
            }
          }}
        />
      )}
      {tab === "members" ? (
        <MembersTab slug={slug} title={title} onZone={setZone} onOpenChange={setViewing} />
      ) : null}
      {tab === "plans" ? <PlansTab slug={slug} title={title} /> : null}
      {tab === "emails" ? <EmailsTab slug={slug} zone={zone} onZone={setZone} /> : null}
      {tab === "templates" ? <TemplatesTab slug={slug} onUnsavedChange={setUnsaved} /> : null}
      <ConfirmDialog
        open={leaving !== null || blocker.state === "blocked"}
        onOpenChange={(open) => {
          if (!open) {
            setLeaving(null);
            if (blocker.state === "blocked") {
              blocker.reset();
            }
          }
        }}
        title="Leave without saving?"
        description="Your changes to the email templates will be lost."
        confirmLabel="Leave"
        cancelLabel="Stay"
        tone="danger"
        onConfirm={() => {
          if (blocker.state === "blocked") {
            blocker.proceed();
          } else if (leaving !== null) {
            setUnsaved(false);
            setTab(leaving);
            setLeaving(null);
          }
        }}
      />
    </div>
  );
}
