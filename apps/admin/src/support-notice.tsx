import { Logo } from "@community-hub/ui";
import { useEffect } from "react";

import { SUPPORT_MESSAGES, type SupportNotice } from "./support-session";

// The whole page once an admin session is over, or could not be opened: the message and nothing
// else. It is not the staff sign-in page, and nothing on it asks for a sign-in.
export function SupportNoticeScreen({ notice }: { notice: SupportNotice }) {
  useEffect(() => {
    document.title = "Community Hub support";
  }, []);
  return (
    <main className="min-h-screen bg-background flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-card border border-border rounded-lg p-6 flex flex-col gap-4 shadow-sm">
        <div className="flex justify-center">
          <Logo variant="outline-teal" />
        </div>
        <h1 className="text-[22px] leading-[28px] font-bold text-foreground text-center">
          Community Hub support
        </h1>
        <p role="status" className="m-0 text-center text-foreground">
          {SUPPORT_MESSAGES[notice]}
        </p>
      </div>
    </main>
  );
}
