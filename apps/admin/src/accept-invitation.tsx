import { Alert, Button, Field, Input } from "@community-hub/ui";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import { post } from "./api";
import { useCommunity } from "./community";
import { readAccessToken } from "./directory";
import { clearInviteToken, getInviteToken } from "./invite-token";
import { ScreenTitle } from "./screen-title";
import { signOut } from "./sign-out";

type Phase =
  | "idle"
  | "sending"
  | "failed"
  | "accepted_no_access"
  | "wrong_address"
  | "no_longer_valid"
  | "read_only";

type Outcome =
  | { kind: "accepted"; communitySlug: string }
  | { kind: "wrong_address" }
  | { kind: "no_longer_valid" }
  | { kind: "read_only" }
  | { kind: "code_invalid" }
  | { kind: "failed" };

const CODE_MISSING = "Enter the invitation code.";
const CODE_INVALID =
  "That code is not valid. Check it, or ask the person who invited you for a new one.";

async function errorCode(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("error" in body)) {
      return undefined;
    }
    return typeof body.error === "string" ? body.error : undefined;
  } catch {
    return undefined;
  }
}

async function acceptedSlug(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("communitySlug" in body)) {
      return undefined;
    }
    const slug = body.communitySlug;
    return typeof slug === "string" && slug !== "" ? slug : undefined;
  } catch {
    return undefined;
  }
}

async function readOutcome(response: Response): Promise<Outcome> {
  if (response.status === 200) {
    const communitySlug = await acceptedSlug(response);
    return communitySlug === undefined ? { kind: "failed" } : { kind: "accepted", communitySlug };
  }
  if (response.status === 402) {
    return { kind: "read_only" };
  }
  const code = await errorCode(response);
  if (response.status === 403 && code === "wrong_address") {
    return { kind: "wrong_address" };
  }
  if (response.status === 403 && code === "invitation_code_invalid") {
    return { kind: "code_invalid" };
  }
  if (
    (response.status === 404 && code === "invitation_invalid") ||
    (response.status === 409 && code === "invitation_void")
  ) {
    return { kind: "no_longer_valid" };
  }
  return { kind: "failed" };
}

export function AcceptInvitation() {
  const navigate = useNavigate();
  const { reload } = useCommunity();
  const [phase, setPhase] = useState<Phase>("idle");
  // What the person typed: in this state only, never in the address or in storage.
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | undefined>(undefined);
  const codeField = useRef<HTMLInputElement>(null);
  const message = useRef<HTMLDivElement>(null);
  const inFlight = useRef(false);
  const signingOut = useRef(false);
  const alive = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const showAccept = phase === "idle" || phase === "sending" || phase === "failed";

  // The field and the button are gone: focus goes to the message that replaced them.
  useEffect(() => {
    if (!showAccept) {
      message.current?.focus();
    }
  }, [showAccept]);

  // The field takes focus when its message appears.
  useEffect(() => {
    if (codeError !== undefined) {
      codeField.current?.focus();
    }
  }, [codeError]);

  async function accept(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (inFlight.current) {
      return;
    }
    const token = getInviteToken();
    if (token === undefined) {
      return;
    }
    if (readAccessToken() === null) {
      if (alive.current) {
        setPhase("idle");
      }
      await navigate("/sign-in", { replace: true });
      return;
    }
    if (code.trim() === "") {
      setCodeError(CODE_MISSING);
      codeField.current?.focus();
      return;
    }
    inFlight.current = true;
    setCodeError(undefined);
    setPhase("sending");
    try {
      const response = await post("/v1/invitations/accept", { token, code });
      if (response === "unavailable") {
        if (alive.current) {
          setPhase("failed");
        }
        return;
      }
      if (response.status === 401) {
        // The session ended: the shell sends the person to sign in, and the invitation is kept.
        if (alive.current) {
          setPhase("idle");
        }
        return;
      }
      const outcome = await readOutcome(response);
      // A code that was refused keeps the link, so the person can try again.
      if (outcome.kind !== "failed" && outcome.kind !== "code_invalid") {
        clearInviteToken();
      }
      if (!alive.current) {
        return;
      }
      if (outcome.kind === "failed") {
        setPhase("failed");
        return;
      }
      if (outcome.kind === "code_invalid") {
        setPhase("idle");
        setCodeError(CODE_INVALID);
        return;
      }
      setCode("");
      if (outcome.kind !== "accepted") {
        setPhase(outcome.kind);
        return;
      }
      await reload(outcome.communitySlug);
      const capabilities = await post("/v1/access/capabilities", {
        communitySlug: outcome.communitySlug,
      });
      if (!alive.current) {
        return;
      }
      if (capabilities !== "unavailable" && capabilities.status === 403) {
        setPhase("accepted_no_access");
        return;
      }
      await navigate("/settings/users");
    } finally {
      inFlight.current = false;
    }
  }

  async function handleSignOut(): Promise<void> {
    if (signingOut.current) {
      return;
    }
    signingOut.current = true;
    try {
      await signOut();
    } finally {
      signingOut.current = false;
    }
  }

  return (
    <>
      <ScreenTitle>Accept invitation</ScreenTitle>
      {phase === "failed" ? <Alert live="assertive">Something went wrong. Try again.</Alert> : null}
      {showAccept ? null : (
        <div ref={message} tabIndex={-1} className="grid justify-items-start gap-3">
          {phase === "accepted_no_access" ? (
            <Alert live="polite">
              Your invitation was accepted. An administrator will give you access.
            </Alert>
          ) : null}
          {phase === "no_longer_valid" ? (
            <Alert live="assertive">This invitation is no longer valid. Ask for a new one.</Alert>
          ) : null}
          {phase === "read_only" ? (
            <Alert live="polite">
              <span>Read-only until billing is settled</span>
            </Alert>
          ) : null}
          {phase === "wrong_address" ? (
            <>
              <Alert live="assertive">
                This invitation was sent to a different address. Sign out and sign in with that
                address.
              </Alert>
              <Button
                type="button"
                onClick={() => {
                  void handleSignOut();
                }}
              >
                Sign out
              </Button>
            </>
          ) : null}
        </div>
      )}
      {showAccept ? (
        <form
          className="grid max-w-md gap-4"
          noValidate
          onSubmit={(event) => {
            void accept(event);
          }}
        >
          <Field
            label="Invitation code"
            announceError={false}
            {...(codeError === undefined ? {} : { error: codeError })}
          >
            <Input
              ref={codeField}
              className="font-mono"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              maxLength={64}
              value={code}
              onChange={(event) => {
                setCode(event.target.value);
                setCodeError(undefined);
              }}
            />
          </Field>
          {/* Announces the field's message also when focus is already on the field. */}
          <div aria-live="assertive" className="sr-only">
            {codeError}
          </div>
          <Button
            className="justify-self-start"
            type="submit"
            disabled={phase === "sending"}
            focusableWhenDisabled
          >
            Accept invitation
          </Button>
        </form>
      ) : null}
    </>
  );
}
