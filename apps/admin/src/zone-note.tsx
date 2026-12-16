import { useEffect, useState } from "react";

import { getCommunityInfo } from "./community-info-api";
import { usePeopleAccess } from "./people-access";

function browserZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/**
 * "Times in <zone>", shown on the Notice Board, Events and Enquiries screens when the community has
 * saved a time zone that differs from this browser's. It reads Community Info, which needs
 * settings.manage, so a person without it, or without a saved zone, sees nothing at all.
 */
export function ZoneNote({ communitySlug }: { communitySlug: string }) {
  const { access } = usePeopleAccess();
  const allowed = access.permissions["settings.manage"] === true;
  const [zone, setZone] = useState<string | null>(null);

  useEffect(() => {
    if (!allowed) {
      return undefined;
    }
    let current = true;
    void getCommunityInfo(communitySlug).then((outcome) => {
      if (current && outcome.kind === "ok" && outcome.data.profile !== null) {
        setZone(outcome.data.profile.timeZone);
      }
    });
    return () => {
      current = false;
    };
  }, [allowed, communitySlug]);

  if (zone === null || zone === browserZone()) {
    return null;
  }
  return (
    <p className="m-0 text-sm text-muted-foreground" data-testid="zone-note">
      Times in {zone.replaceAll("_", " ")}
    </p>
  );
}
