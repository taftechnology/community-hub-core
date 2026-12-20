import { type ReactNode, useEffect, useRef, useState } from "react";

import { readErrorCode } from "./duplicate-deleted";
import { FreshCheck, useFreshCheckCalls } from "./fresh-check";
import { MESSAGES, NoticeAlert, useAttempt } from "./second-factor";

// A call that opens something of a child's: a field of the request, or its certificate. The server
// answers 403 `fresh_required` until the Community Admin has passed "Confirm it's you"; the check
// is asked for once, the call is made again, and a second answer like that is an error (ADR 0017,
// ADR 0042). What a call answers is handed to the caller and kept nowhere else.

const TEXT = {
  recovery: "Sign in again with your authenticator app or passkey to view children's details",
  notAllowed: "Not allowed",
  signedOut: "Your sign-in has ended. Sign in again.",
  reason: "Do this before you view a child's details.",
} as const;

type Call = () => Promise<Response | "unavailable">;
type Accept = (response: Response) => Promise<void> | void;

function GateCheck({ onPassed, onCancel }: { onPassed: () => void; onCancel: () => void }) {
  const calls = useFreshCheckCalls();
  return (
    <FreshCheck
      level={3}
      reason={TEXT.reason}
      loading={calls.loading}
      hasApp={calls.hasApp}
      passkeyUsable={calls.passkeyUsable}
      onCode={async (code) => {
        const outcome = await calls.onCode(code);
        if (outcome === "passed") {
          onPassed();
        }
        return outcome;
      }}
      onPasskey={async () => {
        const outcome = await calls.onPasskey();
        if (outcome === "passed") {
          onPassed();
        }
        return outcome;
      }}
      onCancel={onCancel}
    />
  );
}

export function useGatedCall(): {
  run: (call: Call, accept: Accept) => void;
  busy: boolean;
  notice: ReactNode;
  panel: ReactNode;
} {
  const attempt = useAttempt();
  const [waiting, setWaiting] = useState<{ call: Call; accept: Accept } | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function perform(call: Call, accept: Accept, retried: boolean): Promise<void> {
    const response = await call();
    if (!alive.current) {
      return;
    }
    if (response === "unavailable") {
      attempt.showNotice(MESSAGES.generic);
      return;
    }
    if (response.status === 200) {
      await accept(response);
      return;
    }
    if (response.status === 403) {
      const code = await readErrorCode(response);
      if (!alive.current) {
        return;
      }
      if (code === "fresh_required" && !retried) {
        setWaiting({ call, accept });
        return;
      }
      if (code === "recovery_session") {
        attempt.showNotice(TEXT.recovery);
        return;
      }
      attempt.showNotice(code === null ? TEXT.notAllowed : MESSAGES.generic);
      return;
    }
    attempt.showNotice(response.status === 401 ? TEXT.signedOut : MESSAGES.generic);
  }

  return {
    run: (call, accept) => {
      if (waiting !== null) {
        return;
      }
      void attempt.run(() => perform(call, accept, false));
    },
    busy: attempt.busy || waiting !== null,
    notice: <NoticeAlert notice={attempt.notice} />,
    panel:
      waiting === null ? null : (
        <GateCheck
          onPassed={() => {
            const next = waiting;
            setWaiting(null);
            void attempt.run(() => perform(next.call, next.accept, true));
          }}
          onCancel={() => {
            setWaiting(null);
          }}
        />
      ),
  };
}
