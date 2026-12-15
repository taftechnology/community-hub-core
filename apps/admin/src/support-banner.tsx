import { Button } from "@community-hub/ui";
import { useRef } from "react";

import { useCommunity } from "./community";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";
import { endSupportSession } from "./api";
import { readSupportSession } from "./support-session";

// What the person sees on every page of an admin session. It names the community, says what is not
// available and that every action is recorded, and ends the session. It sits above the content and
// wraps at phone width, so it never covers a control.
export function SupportBanner() {
  const { access } = usePeopleAccess();
  const { label } = useCommunity();
  const marker = readSupportSession();
  const ending = useRef(false);
  const name =
    access.supportSession?.communityName ??
    (marker?.name !== null && marker?.name !== undefined && marker.name !== ""
      ? marker.name
      : label !== ""
        ? label
        : (marker?.slug ?? ""));

  return (
    <div
      role="region"
      aria-label="Support session"
      className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted px-4 py-3 text-sm text-foreground"
    >
      <p className="m-0 min-w-0 flex-1 basis-64">
        Support session for {name}. Sensitive information is not available. Every action is
        recorded.
      </p>
      <Button
        type="button"
        variant="outline"
        onClick={() => {
          if (ending.current) {
            return;
          }
          ending.current = true;
          void endSupportSession();
        }}
      >
        End session
      </Button>
    </div>
  );
}

// What a closed screen shows in an admin session, in place of the screen and in place of an error.
export function SupportClosedPage() {
  return (
    <>
      <ScreenTitle>Not available in a support session</ScreenTitle>
      <p className="max-w-prose">
        This screen can hold personal details, so support cannot open it. Choose another screen from
        the menu.
      </p>
    </>
  );
}
