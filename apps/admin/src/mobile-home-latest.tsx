import {
  MOBILE_HOME_LIMITS,
  MOBILE_WELCOME_DEFAULTS,
  type MobileHomeSaveResponse,
} from "@community-hub/contracts/mobile-home";
import {
  Alert,
  Button,
  Field,
  Input,
  Panel,
  RadioCards,
  Switch,
  Textarea,
} from "@community-hub/ui";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { saveMobileHome } from "./mobile-home-api";
import { MOBILE_TEXT, type TabProps } from "./mobile-home-model";
import { PictureField, type PictureValue } from "./mobile-home-picture";
import { PostsPanel } from "./mobile-home-posts";
import { useWritesOff } from "./writes-off";

// The Latest Updates tab: the app's logo and welcome banner, saved together, and below them the
// community feed, whose posts are saved one at a time and never touch the settings.

export const LATEST_TEXT = {
  bannerPictureNote: "Choose a picture, or switch back to Text banner, before saving.",
  logoHint: "If you leave this empty, the app uses your Community Info logo.",
  logoChild: "Do not use a photo of a child.",
  bannerHint: "A wide picture works best, about 2 to 1.",
  bannerChild: "Do not use a photo of a child.",
  placeholderNote: "If a box is empty, the app shows the default text you can see in it.",
} as const;

interface Draft {
  readonly logo: PictureValue;
  readonly show: boolean;
  readonly style: "text" | "picture";
  readonly title: string;
  readonly description: string;
  readonly showTag: boolean;
  readonly banner: PictureValue;
}

type Source = Pick<MobileHomeSaveResponse, "logoFileId" | "logoUrl" | "welcome">;

function draftOf(source: Source): Draft {
  return {
    logo: { fileId: source.logoFileId, url: source.logoUrl },
    show: source.welcome.show,
    style: source.welcome.style,
    title: source.welcome.title,
    description: source.welcome.description,
    showTag: source.welcome.showTag,
    banner: { fileId: source.welcome.pictureFileId, url: source.welcome.pictureUrl },
  };
}

const same = (a: Draft, b: Draft): boolean =>
  a.logo.fileId === b.logo.fileId &&
  a.show === b.show &&
  a.style === b.style &&
  a.title === b.title &&
  a.description === b.description &&
  a.showTag === b.showTag &&
  a.banner.fileId === b.banner.fileId;

export function LatestTab({ slug, home, onSaved, onReload, onDirtyChange }: TabProps) {
  const [baseline, setBaseline] = useState<Draft>(() => draftOf(home));
  const [draft, setDraft] = useState<Draft>(() => draftOf(home));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const { writesOff, refused } = useWritesOff();
  const noticeRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const dirty = !same(draft, baseline);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    onDirtyChange(dirty);
    return () => {
      onDirtyChange(false);
    };
  }, [dirty, onDirtyChange]);
  useEffect(() => {
    if (conflict || message !== null || saved) {
      noticeRef.current?.focus();
    }
  }, [conflict, message, saved]);

  function set<K extends keyof Draft>(key: K, value: Draft[K]) {
    setSaved(false);
    setDraft((previous) => ({ ...previous, [key]: value }));
  }

  const needsPicture = draft.style === "picture" && draft.banner.fileId === null;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || needsPicture || writesOff) {
      return;
    }
    setBusy(true);
    setMessage(null);
    setErrors({});
    setSaved(false);
    const outcome = await saveMobileHome(slug, {
      tab: "latest",
      version: home.version,
      logoFileId: draft.logo.fileId,
      welcome: {
        show: draft.show,
        style: draft.style,
        title: draft.title,
        description: draft.description,
        showTag: draft.showTag,
        pictureFileId: draft.banner.fileId,
      },
    });
    if (!mounted.current) {
      return;
    }
    setBusy(false);
    if (outcome.kind === "ok") {
      const next = draftOf(outcome.data);
      setBaseline(next);
      setDraft(next);
      setSaved(true);
      onSaved(outcome.data);
    } else if (outcome.kind === "invalid") {
      setErrors(outcome.fields);
      setMessage(MOBILE_TEXT.notSaved);
    } else if (outcome.kind === "conflict") {
      setConflict(true);
    } else {
      setMessage((outcome.kind === "failed" ? refused(outcome) : null) ?? MOBILE_TEXT.saveFailed);
    }
  }

  const err = (key: string) => (errors[key] !== undefined ? { error: errors[key] } : {});
  const problems = Object.entries(errors);

  return (
    <div className="grid gap-4">
      <Panel title="App logo and welcome banner" level={2}>
        <form
          className="grid gap-4"
          noValidate
          onSubmit={(event) => {
            void submit(event);
          }}
        >
          {/* Locked, not hidden, so every setting can still be read. */}
          <fieldset disabled={writesOff} className="contents">
            <PictureField
              slug={slug}
              label="App logo"
              value={draft.logo}
              onChange={(logo) => {
                set("logo", logo);
              }}
              hint={LATEST_TEXT.logoHint}
              childHint={LATEST_TEXT.logoChild}
              error={errors.logo}
            />

            <Switch
              label="Show the welcome banner"
              checked={draft.show}
              onChange={(event) => {
                set("show", event.target.checked);
              }}
            />
            <RadioCards
              legend="Banner style"
              name="mobile-banner-style"
              value={draft.style}
              onChange={(value) => {
                set("style", value === "picture" ? "picture" : "text");
              }}
              options={[
                { value: "text", label: "Text banner" },
                { value: "picture", label: "Picture" },
              ]}
            />
            <Field
              label="Banner title"
              help={`${LATEST_TEXT.placeholderNote} Up to ${String(MOBILE_HOME_LIMITS.welcomeTitle)} characters.`}
              {...err("welcome.title")}
              // The message above the buttons announces this one.
              announceError={false}
            >
              <Input
                value={draft.title}
                placeholder={MOBILE_WELCOME_DEFAULTS.title}
                onChange={(event) => {
                  set("title", event.target.value);
                }}
              />
            </Field>
            <Field
              label="Banner description"
              help={`Up to ${String(MOBILE_HOME_LIMITS.welcomeDescription)} characters.`}
              {...err("welcome.description")}
              // The message above the buttons announces this one.
              announceError={false}
            >
              <Textarea
                rows={3}
                value={draft.description}
                placeholder={MOBILE_WELCOME_DEFAULTS.description}
                onChange={(event) => {
                  set("description", event.target.value);
                }}
              />
            </Field>
            {draft.style === "text" && (
              <Switch
                label="Show the 'Parish Hub' tag"
                checked={draft.showTag}
                onChange={(event) => {
                  set("showTag", event.target.checked);
                }}
              />
            )}
            {draft.style === "picture" && (
              <PictureField
                slug={slug}
                label="Banner picture"
                value={draft.banner}
                onChange={(banner) => {
                  set("banner", banner);
                }}
                hint={LATEST_TEXT.bannerHint}
                childHint={LATEST_TEXT.bannerChild}
                error={errors["welcome.picture"] ?? errors.picture}
                previewClass="h-24 w-auto max-w-full object-contain"
              />
            )}
            {needsPicture && (
              <p id="mobile-banner-note" className="m-0 text-[13px] text-muted-foreground">
                {LATEST_TEXT.bannerPictureNote}
              </p>
            )}
          </fieldset>

          <div ref={noticeRef} tabIndex={-1} className="grid gap-2 outline-none empty:hidden">
            {conflict && (
              <Alert live="assertive" variant="destructive">
                <span>{MOBILE_TEXT.conflict}</span>{" "}
                <Button type="button" onClick={onReload}>
                  Reload
                </Button>
              </Alert>
            )}
            {message !== null && !conflict && (
              <Alert live="assertive" variant="destructive">
                <span>{message}</span>
                {problems.length > 0 && (
                  <ul className="m-0 mt-1 list-disc pl-5">
                    {problems.map(([key, text]) => (
                      <li key={key}>{text}</li>
                    ))}
                  </ul>
                )}
              </Alert>
            )}
            {saved && <Alert live="polite">{MOBILE_TEXT.saved}</Alert>}
          </div>

          {writesOff ? null : (
            <div>
              <Button
                type="submit"
                disabled={busy || needsPicture}
                {...(needsPicture ? { "aria-describedby": "mobile-banner-note" } : {})}
              >
                Save settings
              </Button>
            </div>
          )}
        </form>
      </Panel>
      <PostsPanel slug={slug} />
    </div>
  );
}
