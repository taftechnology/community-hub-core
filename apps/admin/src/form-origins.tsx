import { Alert, Button, Field, Input, Panel } from "@community-hub/ui";
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react";

import { useCommunity } from "./community";
import { failureText, getOrigins, normaliseOrigin, ORIGIN_MAX, saveOrigins } from "./forms-api";
import { usePeopleAccess } from "./people-access";
import { useWritesOff } from "./writes-off";

// Forms: the website addresses that may send this community's forms. Only an https address is
// accepted, written as scheme and host (and a port if there is one), with no path. The list is
// saved whole by the service, so adding or removing one sends the list that results, and what
// the screen shows is what the service answered.

const TEXT = {
  heading: "Website addresses",
  help: "Forms can only be sent from the websites listed here. Use the address of the site, for example https://www.example.org.",
  label: "Website address",
  add: "Add address",
  loading: "Loading website addresses",
  loadFailed: "The website addresses could not be loaded.",
  saveFailed: "The website addresses could not be saved. Try again.",
  invalid: "Enter an https address with no path, for example https://www.example.org.",
  duplicate: "That address is already listed.",
  none: "No website addresses yet. Forms cannot be sent from a website until you add one.",
  added: "Website address added.",
  removed: "Website address removed.",
} as const;

type Load =
  | { kind: "loading" }
  | { kind: "error"; text: string }
  | { kind: "ready"; origins: readonly string[] };

export function FormOrigins() {
  const { access } = usePeopleAccess();
  const { slug } = useCommunity();
  const permitted = access.permissions["forms.manage"] === true;
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [draft, setDraft] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const { writesOff, refused } = useWritesOff();
  const [problem, setProblem] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const guard = useCallback(() => {
    generation.current += 1;
    const mine = generation.current;
    return () => mounted.current && generation.current === mine;
  }, []);

  useEffect(() => {
    if (!permitted || slug === "") {
      return;
    }
    const isCurrent = guard();
    setLoad({ kind: "loading" });
    setDraft("");
    setFieldError(null);
    setProblem(null);
    setMessage("");
    void (async () => {
      const outcome = await getOrigins(slug, isCurrent);
      if (outcome.kind === "stale") {
        return;
      }
      if (outcome.kind !== "ok") {
        setLoad({ kind: "error", text: failureText(outcome, TEXT.loadFailed) });
        return;
      }
      setLoad({ kind: "ready", origins: outcome.data.origins });
    })();
  }, [permitted, slug, guard]);

  if (!permitted) {
    return null;
  }

  async function change(next: readonly string[], done: string): Promise<boolean> {
    if (writesOff || busy) {
      return false;
    }
    setBusy(true);
    setProblem(null);
    setMessage("");
    const isCurrent = guard();
    const outcome = await saveOrigins(slug, next, isCurrent);
    if (outcome.kind === "stale") {
      return false;
    }
    setBusy(false);
    if (outcome.kind !== "ok") {
      setProblem(refused(outcome) ?? failureText(outcome, TEXT.saveFailed));
      return false;
    }
    setLoad({ kind: "ready", origins: outcome.data.origins });
    setMessage(done);
    return true;
  }

  async function onAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (load.kind !== "ready") {
      return;
    }
    const origin = normaliseOrigin(draft);
    if (origin === null) {
      setFieldError(TEXT.invalid);
      return;
    }
    if (load.origins.includes(origin)) {
      setFieldError(TEXT.duplicate);
      return;
    }
    setFieldError(null);
    if (await change([...load.origins, origin], TEXT.added)) {
      setDraft("");
    }
  }

  return (
    <Panel title={TEXT.heading} level={2}>
      <div className="grid gap-3">
        <p className="m-0 text-sm text-muted-foreground">{TEXT.help}</p>
        <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
          {message}
        </div>
        {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
        {load.kind === "loading" ? <p role="status">{TEXT.loading}</p> : null}
        {load.kind === "error" ? <Alert variant="destructive">{load.text}</Alert> : null}
        {load.kind === "ready" ? (
          <>
            {load.origins.length === 0 ? (
              <p className="m-0 text-sm text-muted-foreground">{TEXT.none}</p>
            ) : (
              <ul aria-label="Website addresses" className="m-0 grid list-none gap-2 p-0">
                {load.origins.map((origin) => (
                  <li key={origin} className="flex flex-wrap items-center gap-2">
                    <span className="break-all">{origin}</span>
                    {writesOff ? null : (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={busy}
                        aria-label={`Remove ${origin}`}
                        onClick={() => {
                          void change(
                            load.origins.filter((item) => item !== origin),
                            TEXT.removed,
                          );
                        }}
                      >
                        Remove
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {/* An address already typed stays when saving is refused. */}
            {writesOff && draft === "" ? null : (
              <form
                noValidate
                className="flex flex-wrap items-end gap-2"
                onSubmit={(event) => void onAdd(event)}
              >
                <Field label={TEXT.label} {...(fieldError === null ? {} : { error: fieldError })}>
                  <Input
                    id="form-origin"
                    type="text"
                    inputMode="url"
                    autoComplete="off"
                    value={draft}
                    maxLength={ORIGIN_MAX}
                    onChange={(event) => {
                      setDraft(event.target.value);
                      setFieldError(null);
                    }}
                  />
                </Field>
                {writesOff ? null : (
                  <Button type="submit" disabled={busy}>
                    {TEXT.add}
                  </Button>
                )}
              </form>
            )}
          </>
        ) : null}
      </div>
    </Panel>
  );
}
