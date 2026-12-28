import { Alert, Tabs } from "@community-hub/ui";
import { useRef, useState } from "react";

import { useCommunity } from "./community";
import { MESSAGES } from "./membership-api";
import { MembersTab } from "./membership-members";
import { PlansTab } from "./membership-plans";
import { useMembershipWrites } from "./membership-writes";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";

const TEXT = {
  permission: "You do not have access to this page.",
  plan: "Membership is not included in your plan. Upgrade your plan to use Membership.",
} as const;

// The Emails and Email templates tabs join this list when they are built.
const TABS = [
  { value: "members", label: "Members" },
  { value: "plans", label: "Plans" },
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
  const title = useRef<HTMLHeadingElement>(null);
  return (
    <div className="flex flex-col gap-6">
      <ScreenTitle ref={title}>Membership</ScreenTitle>
      {writes.readOnly ? <Alert variant="warning">{MESSAGES.readOnly}</Alert> : null}
      {viewing ? null : (
        <Tabs label="Membership sections" items={TABS} value={tab} onValueChange={setTab} />
      )}
      {tab === "plans" ? (
        <PlansTab slug={slug} title={title} />
      ) : (
        <MembersTab slug={slug} title={title} onOpenChange={setViewing} />
      )}
    </div>
  );
}
