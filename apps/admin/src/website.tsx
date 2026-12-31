import {
  Alert,
  Button,
  ConfirmDialog,
  Field,
  Input,
  Panel,
  Skeleton,
  StatusBadge,
} from "@community-hub/ui";
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";

import { useCommunity } from "./community";
import { formatMoment } from "./broadcasts-api";
import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";
import {
  type AddressCheck,
  checkAddress,
  createWebsite,
  failureText,
  getWebsite,
  MAX_LABEL,
  MESSAGES,
  removeWebsite,
  type Website,
} from "./website-api";
import { useWritesOff } from "./writes-off";

// Website & CMS: creating a community's website, and what has become of it. Everything shown is
// what the service answered. A build goes on by itself, so while one runs the screen asks again
// every few seconds, and leaving the page changes nothing.

const TEXT = {
  title: "Website & CMS",
  permission: "You do not have access to this page.",
  plan: "Website & CMS is not included in your plan. Upgrade your plan to use Website & CMS.",
  community: "Choose a community to see its website.",
  loadFailed: "The website could not be loaded.",
  createHeading: "Create your website",
  intro: "Your community gets one website. Nobody sees it until it is published.",
  editorOnly: "There is no website yet. An owner or admin has to create it.",
  label: "Website address",
  help: "The first part of the website's address, for example st-anne-parish.",
  create: "Create website",
  again: "Try again",
  createFailed: "The website could not be created. Try again.",
  checking: "Checking the address",
  free: "That address is free.",
  suggestions: "Free addresses",
  heading: "Your website",
  buildingBadge: "Being built",
  building: "This usually takes one to three minutes. You can leave this page.",
  waiting: "Getting started",
  progress: "Website progress",
  readyBadge: "Not published yet",
  ready: "The website is built. Nobody else can see it until it is published.",
  publicBadge: "Public",
  suspendedBadge: "Suspended",
  suspended: "This website is suspended. Contact support.",
  removingBadge: "Being removed",
  removing: "The website is being removed. You can create a new one when it is gone.",
  remove: "Remove website",
  removeTitle: "Remove this website?",
  removeText:
    "The website and everything on it are deleted. This cannot be undone. You can create a new one afterwards.",
  cancel: "Cancel",
  removed: "Website removed.",
  removeFailed: "The website could not be removed. Try again.",
} as const;

const POLL_MS = 4_000;
const TYPING_MS = 500;

export function WebsitePage() {
  const { access } = usePeopleAccess();
  const { slug, version } = useCommunity();
  const manage = access.permissions["website.manage"] === true;
  const refusal =
    !manage && access.permissions["website.edit"] !== true ? (
      <p>{TEXT.permission}</p>
    ) : access.entitlements["website.jellycube"] !== true ? (
      <Alert variant="warning">{TEXT.plan}</Alert>
    ) : slug === "" ? (
      <p>{TEXT.community}</p>
    ) : null;

  if (refusal !== null) {
    return (
      <div className="flex flex-col gap-4">
        <ScreenTitle>{TEXT.title}</ScreenTitle>
        {refusal}
      </div>
    );
  }
  // Another community starts again from nothing, and an answer for the old one is dropped with it.
  return <WebsiteScreen key={`${slug}|${String(version)}`} slug={slug} manage={manage} />;
}

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly text: string }
  | { readonly kind: "ready"; readonly website: Website };

function WebsiteScreen({ slug, manage }: { slug: string; manage: boolean }) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [message, setMessage] = useState("");
  const title = useRef<HTMLHeadingElement>(null);
  // Counts what the screen was told. An answer to a question asked before is dropped.
  const generation = useRef(0);

  const guard = useCallback(() => {
    generation.current += 1;
    const mine = generation.current;
    return () => generation.current === mine;
  }, []);

  const read = useCallback(async () => {
    const outcome = await getWebsite(slug, guard());
    if (outcome.kind === "stale") {
      return;
    }
    if (outcome.kind === "ok") {
      setLoad({ kind: "ready", website: outcome.data });
      return;
    }
    // What was already on screen stays there, and the next reading may work.
    setLoad((now) =>
      now.kind === "ready"
        ? { kind: "ready", website: { ...now.website, reachable: false } }
        : { kind: "error", text: failureText(outcome, TEXT.loadFailed) },
    );
  }, [slug, guard]);

  useEffect(() => {
    void read();
    return () => {
      generation.current += 1;
    };
  }, [read]);

  const state = load.kind === "ready" ? load.website.state : null;
  const inProgress = state === "building" || state === "removing";
  useEffect(() => {
    if (!inProgress) {
      return;
    }
    // One question at a time: the next is asked some seconds after the last was answered.
    const timer = setTimeout(() => void read(), POLL_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [inProgress, load, read]);

  /** Shows what a button did. The button is gone by then, so the title gets the focus. */
  const show = useCallback((website: Website, said = "") => {
    setLoad({ kind: "ready", website });
    setMessage(said);
    title.current?.focus();
  }, []);

  return (
    <div className="flex flex-col gap-6">
      <ScreenTitle ref={title}>{TEXT.title}</ScreenTitle>
      <div
        role="status"
        aria-live="polite"
        className="text-sm font-medium text-primary-ink empty:hidden"
      >
        {message}
      </div>
      {load.kind === "loading" ? (
        <div role="status" aria-label="Loading the website">
          <Skeleton />
        </div>
      ) : load.kind === "error" ? (
        <Alert variant="destructive">{load.text}</Alert>
      ) : (
        <>
          {load.website.reachable ? null : <Alert variant="warning">{MESSAGES.unreachable}</Alert>}
          <Body slug={slug} website={load.website} manage={manage} guard={guard} onChange={show} />
        </>
      )}
    </div>
  );
}

interface BodyProps {
  readonly slug: string;
  readonly website: Website;
  readonly manage: boolean;
  readonly guard: () => () => boolean;
  readonly onChange: (website: Website, said?: string) => void;
}

function Body(props: BodyProps) {
  const { website, manage } = props;
  switch (website.state) {
    case "not_set_up":
      return <p className="m-0">{MESSAGES.not_set_up}</p>;
    case "none":
      return manage ? <CreateForm {...props} /> : <p className="m-0">{TEXT.editorOnly}</p>;
    case "failed":
      return manage ? (
        <CreateForm {...props} />
      ) : (
        <Alert variant="destructive">{MESSAGES[website.problem ?? "build_failed"]}</Alert>
      );
    case "building":
      return (
        <WebsitePanel
          website={website}
          badge={<StatusBadge tone="info">{TEXT.buildingBadge}</StatusBadge>}
        >
          <div className="flex flex-wrap items-center gap-3">
            <progress
              aria-label={TEXT.progress}
              max={100}
              className="w-48"
              {...(website.percent === null ? {} : { value: website.percent })}
            />
            <span className="text-sm text-muted-foreground">
              {website.stage ?? TEXT.waiting}
              {website.percent === null ? null : `, ${String(website.percent)}%`}
            </span>
          </div>
          <p className="m-0 text-sm text-muted-foreground">{TEXT.building}</p>
        </WebsitePanel>
      );
    case "removing":
      return (
        <WebsitePanel
          website={website}
          badge={<StatusBadge tone="neutral">{TEXT.removingBadge}</StatusBadge>}
        >
          <p className="m-0 text-sm text-muted-foreground">{TEXT.removing}</p>
        </WebsitePanel>
      );
    case "suspended":
      return (
        <WebsitePanel
          website={website}
          badge={<StatusBadge tone="danger">{TEXT.suspendedBadge}</StatusBadge>}
        >
          <p className="m-0 text-sm text-muted-foreground">{TEXT.suspended}</p>
        </WebsitePanel>
      );
    case "ready":
      return <BuiltWebsite {...props} />;
  }
}

function WebsitePanel({
  website,
  badge,
  linked = false,
  actions,
  children,
}: {
  website: Website;
  badge: ReactNode;
  linked?: boolean;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const { address } = website;
  return (
    <Panel title={TEXT.heading} actions={badge} {...(actions ? { footer: actions } : {})}>
      <div className="grid gap-3">
        {address === null ? null : linked && address.startsWith("https://") ? (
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
        {children}
      </div>
    </Panel>
  );
}

function BuiltWebsite({ slug, website, manage, guard, onChange }: BodyProps) {
  const { writesOff, refused } = useWritesOff();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  if (website.publishedAt !== null) {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return (
      <WebsitePanel
        website={website}
        linked
        badge={<StatusBadge tone="success">{TEXT.publicBadge}</StatusBadge>}
      >
        <p className="m-0 text-sm text-muted-foreground">
          Last published {formatMoment(website.publishedAt, zone, "long")}.
        </p>
      </WebsitePanel>
    );
  }

  async function onRemove() {
    setBusy(true);
    setProblem(null);
    const outcome = await removeWebsite(slug, guard());
    if (outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    if (outcome.kind !== "ok") {
      setProblem(refused(outcome) ?? failureText(outcome, TEXT.removeFailed));
      return;
    }
    setAsking(false);
    onChange(outcome.data, outcome.data.state === "none" ? TEXT.removed : "");
  }

  return (
    <WebsitePanel
      website={website}
      badge={<StatusBadge tone="neutral">{TEXT.readyBadge}</StatusBadge>}
      actions={
        manage && !writesOff ? (
          <Button
            variant="outline"
            onClick={() => {
              setProblem(null);
              setAsking(true);
            }}
          >
            {TEXT.remove}
          </Button>
        ) : undefined
      }
    >
      <p className="m-0 text-sm text-muted-foreground">{TEXT.ready}</p>
      <ConfirmDialog
        open={asking}
        onOpenChange={(open) => {
          if (!busy) {
            setAsking(open);
          }
        }}
        title={TEXT.removeTitle}
        description={TEXT.removeText}
        confirmLabel={TEXT.remove}
        cancelLabel={TEXT.cancel}
        tone="danger"
        pending={busy}
        onConfirm={() => void onRemove()}
        {...(problem === null ? {} : { error: problem })}
      />
    </WebsitePanel>
  );
}

function CreateForm({ slug, website, guard, onChange }: BodyProps) {
  const { writesOff, refused } = useWritesOff();
  const failed = website.state === "failed";
  const [label, setLabel] = useState(website.label ?? website.suggestedLabel);
  const [problem, setProblem] = useState<string | null>(
    failed ? MESSAGES[website.problem ?? "build_failed"] : null,
  );
  const [busy, setBusy] = useState(false);
  const wanted = label.trim().toLowerCase();
  const { check, checking } = useAddressCheck(slug, wanted, !writesOff && !busy);
  const input = useRef<HTMLInputElement>(null);

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (writesOff || busy) {
      return;
    }
    setBusy(true);
    setProblem(null);
    const outcome = await createWebsite(slug, wanted, guard());
    if (outcome.kind === "stale") {
      return;
    }
    setBusy(false);
    if (outcome.kind !== "ok") {
      setProblem(refused(outcome) ?? failureText(outcome, TEXT.createFailed));
      return;
    }
    onChange(outcome.data);
  }

  const wrong =
    check?.available === false
      ? check.reason === "taken"
        ? MESSAGES.address_taken
        : MESSAGES.address_invalid
      : undefined;
  return (
    <Panel title={TEXT.createHeading}>
      <form className="grid max-w-xl gap-4" noValidate onSubmit={(event) => void onSubmit(event)}>
        <p className="m-0 text-sm text-muted-foreground">{TEXT.intro}</p>
        {problem === null ? null : <Alert variant="destructive">{problem}</Alert>}
        <Field
          label={TEXT.label}
          help={TEXT.help}
          {...(wrong === undefined ? {} : { error: wrong })}
        >
          <Input
            ref={input}
            value={label}
            maxLength={MAX_LABEL}
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            disabled={writesOff}
            onChange={(event) => {
              setLabel(event.target.value);
            }}
          />
        </Field>
        <div role="status" className="text-sm text-muted-foreground empty:hidden">
          {checking ? TEXT.checking : check?.available === true ? TEXT.free : null}
        </div>
        {check !== null && check.suggestions.length > 0 ? (
          <div role="group" aria-label={TEXT.suggestions} className="flex flex-wrap gap-2">
            {check.suggestions.map((free) => (
              <Button
                key={free}
                type="button"
                variant="outline"
                onClick={() => {
                  setLabel(free);
                  setProblem(null);
                  input.current?.focus();
                }}
              >
                {free}
              </Button>
            ))}
          </div>
        ) : null}
        {writesOff ? null : (
          <div>
            <Button
              type="submit"
              disabled={busy || wanted === "" || wrong !== undefined}
              aria-busy={busy ? true : undefined}
              focusableWhenDisabled
            >
              {failed ? TEXT.again : TEXT.create}
            </Button>
          </div>
        )}
      </form>
    </Panel>
  );
}

/**
 * Asks whether an address is free, once the person stops typing. No answer is no problem: the
 * address is checked again when the website is created.
 */
function useAddressCheck(slug: string, label: string, on: boolean) {
  const [answer, setAnswer] = useState<{ label: string; check: AddressCheck | null } | null>(null);
  useEffect(() => {
    if (!on || label === "") {
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      void (async () => {
        const outcome = await checkAddress(slug, label, () => current);
        if (outcome.kind !== "stale") {
          setAnswer({ label, check: outcome.kind === "ok" ? outcome.data : null });
        }
      })();
    }, TYPING_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [slug, label, on]);
  const answered = answer !== null && answer.label === label;
  return {
    check: answered ? answer.check : null,
    checking: on && label !== "" && !answered,
  };
}
