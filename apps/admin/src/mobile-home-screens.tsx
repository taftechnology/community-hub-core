import {
  MOBILE_BUILTIN_KEYS,
  MOBILE_HOME_LIMITS,
  MOBILE_TILE_ICONS,
  type MobileTile,
} from "@community-hub/contracts/mobile-home";
import {
  Alert,
  Button,
  ConfirmDialog,
  Dialog,
  Field,
  Input,
  Panel,
  RadioCards,
  Select,
  Switch,
} from "@community-hub/ui";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { saveMobileHome } from "./mobile-home-api";
import { ManageContentDialog } from "./mobile-home-content";
import { MOBILE_TEXT, moved, newScreenKey, type TabProps } from "./mobile-home-model";
import { useMoveButtons } from "./mobile-home-reorder";
import { useWritesOff } from "./writes-off";

// The Screens tab: the quick access tiles on the app's home. Each can be renamed, re-iconed, hidden
// and reordered. The seven app screens are never deleted, because the app opens its own screen for
// them. Everything else is a custom screen and can be added, edited and deleted. Saving sends the
// tiles with their content together, and nothing from the other tabs.

export const SCREENS_TEXT = {
  contactTitle: "Keep the word Contact in this title so the app shows call and email buttons",
  linkNeeded: "Enter a web address that starts with http:// or https://",
  tooMany: `A community keeps at most ${String(MOBILE_HOME_LIMITS.tiles)} screens.`,
  appScreen: "The app opens its own screen for this one, so it cannot be deleted.",
  registrationHint:
    'If you delete this screen, the app\'s Registration and Contact buttons show "Nothing here yet".',
} as const;

export const KIND_LABELS: Readonly<Record<string, string>> = {
  builtin: "App screen",
  cards: "List / Cards",
  contact: "Contact + Form",
  link: "Website link",
};

const CONTACT_KEY = "contact_info";
const REGISTRATION_KEYS: readonly string[] = ["parish_registration", CONTACT_KEY];

export const isAppScreen = (tile: MobileTile): boolean =>
  (MOBILE_BUILTIN_KEYS as readonly string[]).includes(tile.key);

function hasContent(tile: MobileTile): boolean {
  return tile.items.length > 0 || tile.rows.length > 0 || tile.formId !== null;
}

function isHttpAddress(value: string): boolean {
  if (value.length > MOBILE_HOME_LIMITS.link || /\s/.test(value)) {
    return false;
  }
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.host !== "";
  } catch {
    return false;
  }
}

export function ScreensTab({ slug, home, onSaved, onReload, onDirtyChange }: TabProps) {
  const [baseline, setBaseline] = useState<MobileTile[]>(() => home.tiles);
  const [tiles, setTiles] = useState<MobileTile[]>(() => home.tiles);
  const [editing, setEditing] = useState<{ key: string | null } | null>(null);
  const [managing, setManaging] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const { writesOff, refused } = useWritesOff();
  const noticeRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const dirty = JSON.stringify(tiles) !== JSON.stringify(baseline);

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

  const moveButtons = useMoveButtons(
    tiles,
    (tile) => tile.key,
    (tile) => tile.title || "this screen",
    (index, by) => {
      setSaved(false);
      setTiles((previous) => moved(previous, index, by));
    },
  );

  function change(next: (previous: MobileTile[]) => MobileTile[]) {
    setSaved(false);
    setTiles(next);
  }

  function replace(tile: MobileTile) {
    change((previous) => previous.map((entry) => (entry.key === tile.key ? tile : entry)));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || writesOff) {
      return;
    }
    setBusy(true);
    setMessage(null);
    setErrors({});
    setSaved(false);
    const outcome = await saveMobileHome(slug, { tab: "screens", version: home.version, tiles });
    if (!mounted.current) {
      return;
    }
    setBusy(false);
    if (outcome.kind === "ok") {
      setBaseline(outcome.data.tiles);
      setTiles(outcome.data.tiles);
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

  /** A server problem named `tiles.3.title` belongs to the fourth screen. */
  function problemsFor(index: number): string[] {
    const prefix = `tiles.${String(index)}.`;
    return Object.entries(errors)
      .filter(([key]) => key.startsWith(prefix))
      .map(([, text]) => text);
  }
  const summary = Object.entries(errors).map(([key, text]) => {
    const match = /^tiles\.(\d+)\./.exec(key);
    const tile = match ? tiles[Number(match[1])] : undefined;
    return tile ? `${tile.title || "A screen"}: ${text}` : text;
  });

  const editingTile = editing?.key != null ? tiles.find((t) => t.key === editing.key) : undefined;
  const managingTile = managing !== null ? tiles.find((t) => t.key === managing) : undefined;
  const deletingTile = deleting !== null ? tiles.find((t) => t.key === deleting) : undefined;
  const atLimit = tiles.length >= MOBILE_HOME_LIMITS.tiles;

  return (
    <Panel
      title="Quick access screens"
      description="The tiles on the app's home, in the order they show."
      level={2}
      actions={
        writesOff ? null : (
          <Button
            type="button"
            disabled={atLimit}
            onClick={() => {
              setEditing({ key: null });
            }}
          >
            Add custom screen
          </Button>
        )
      }
    >
      <form
        className="grid gap-4"
        noValidate
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        {atLimit && <p className="m-0 text-[13px] text-muted-foreground">{SCREENS_TEXT.tooMany}</p>}
        <ul aria-label="Screens" className="m-0 grid list-none gap-2 p-0">
          {tiles.map((tile, index) => {
            const custom = !isAppScreen(tile);
            const own = problemsFor(index);
            return (
              <li
                key={tile.key}
                className="grid gap-2 rounded-lg border border-border bg-card p-3 text-foreground"
              >
                <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
                  <div className="min-w-0">
                    <p className="m-0 break-words text-[15px] font-semibold">{tile.title}</p>
                    <p className="m-0 break-words text-[13px] text-muted-foreground">
                      {tile.subtitle !== "" ? `${tile.subtitle} · ` : ""}
                      {tile.icon} · {KIND_LABELS[tile.kind] ?? tile.kind}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Switch
                      label="Show"
                      disabled={writesOff}
                      aria-label={`Show ${tile.title}`}
                      checked={tile.enabled}
                      onChange={(event) => {
                        replace({ ...tile, enabled: event.target.checked });
                      }}
                    />
                    {writesOff ? null : moveButtons(index)}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2" hidden={writesOff}>
                  <Button
                    type="button"
                    variant="outline"
                    aria-label={`Edit ${tile.title}`}
                    onClick={() => {
                      setEditing({ key: tile.key });
                    }}
                  >
                    Edit
                  </Button>
                  {custom && tile.kind !== "link" && (
                    <Button
                      type="button"
                      variant="outline"
                      aria-label={`Manage content, ${tile.title}`}
                      onClick={() => {
                        setManaging(tile.key);
                      }}
                    >
                      Manage content
                    </Button>
                  )}
                  {custom && (
                    <Button
                      type="button"
                      variant="outline"
                      aria-label={`Delete ${tile.title}`}
                      onClick={() => {
                        setDeleting(tile.key);
                      }}
                    >
                      Delete
                    </Button>
                  )}
                </div>
                {!custom && (
                  <p className="m-0 text-[13px] text-muted-foreground">{SCREENS_TEXT.appScreen}</p>
                )}
                {own.map((text) => (
                  <p key={text} role="alert" className="m-0 text-[13px] text-destructive">
                    {text}
                  </p>
                ))}
              </li>
            );
          })}
        </ul>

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
              {summary.length > 0 && (
                <ul className="m-0 mt-1 list-disc pl-5">
                  {summary.map((text) => (
                    <li key={text}>{text}</li>
                  ))}
                </ul>
              )}
            </Alert>
          )}
          {saved && <Alert live="polite">{MOBILE_TEXT.saved}</Alert>}
        </div>

        {writesOff ? null : (
          <div>
            <Button type="submit" disabled={busy}>
              Save settings
            </Button>
          </div>
        )}
      </form>

      {editing !== null && (
        <TileDialog
          key={editing.key ?? "new"}
          tile={editingTile ?? null}
          onClose={() => {
            setEditing(null);
          }}
          onApply={(tile) => {
            if (editingTile === undefined) {
              change((previous) => [...previous, tile]);
            } else {
              replace(tile);
            }
            setEditing(null);
          }}
        />
      )}
      {managingTile !== undefined && (
        <ManageContentDialog
          key={managingTile.key}
          tile={managingTile}
          forms={home.forms}
          contact={home.contact}
          onClose={() => {
            setManaging(null);
          }}
          onApply={(tile) => {
            replace(tile);
            setManaging(null);
          }}
        />
      )}
      <ConfirmDialog
        open={deletingTile !== undefined}
        onOpenChange={(open) => {
          if (!open) {
            setDeleting(null);
          }
        }}
        title={`Delete ${deletingTile?.title ?? "this screen"}?`}
        description={`It and its content are removed when you save. ${
          deletingTile !== undefined && REGISTRATION_KEYS.includes(deletingTile.key)
            ? SCREENS_TEXT.registrationHint
            : ""
        }`.trim()}
        confirmLabel="Delete screen"
        cancelLabel="Keep screen"
        tone="danger"
        onConfirm={() => {
          if (deletingTile !== undefined && !isAppScreen(deletingTile)) {
            const key = deletingTile.key;
            change((previous) => previous.filter((tile) => tile.key !== key));
          }
          setDeleting(null);
        }}
      />
    </Panel>
  );
}

const CUSTOM_KINDS = [
  { value: "cards", label: KIND_LABELS.cards ?? "List / Cards" },
  { value: "contact", label: KIND_LABELS.contact ?? "Contact + Form" },
  { value: "link", label: KIND_LABELS.link ?? "Website link" },
];

/** Add a custom screen, or edit any tile's title, subtitle and icon (and a custom one's type). */
function TileDialog(props: {
  tile: MobileTile | null;
  onClose: () => void;
  onApply: (tile: MobileTile) => void;
}) {
  const { tile, onClose, onApply } = props;
  const adding = tile === null;
  const custom = adding || !isAppScreen(tile);
  const [title, setTitle] = useState(tile?.title ?? "");
  const [subtitle, setSubtitle] = useState(tile?.subtitle ?? "");
  const [icon, setIcon] = useState(tile?.icon ?? "Star");
  const [kind, setKind] = useState(tile?.kind ?? "cards");
  const [link, setLink] = useState(tile?.link ?? "");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const locked = tile !== null && hasContent(tile);

  function apply() {
    const next: Record<string, string> = {};
    const trimmed = title.trim();
    if (trimmed === "") {
      next.title = "Enter a title";
    } else if (trimmed.length > MOBILE_HOME_LIMITS.tileTitle) {
      next.title = `Use ${String(MOBILE_HOME_LIMITS.tileTitle)} characters or fewer`;
    } else if (tile?.key === CONTACT_KEY && !/contact/i.test(trimmed)) {
      next.title = SCREENS_TEXT.contactTitle;
    }
    if (subtitle.trim().length > MOBILE_HOME_LIMITS.tileSubtitle) {
      next.subtitle = `Use ${String(MOBILE_HOME_LIMITS.tileSubtitle)} characters or fewer`;
    }
    if (kind === "link" && !isHttpAddress(link.trim())) {
      next.link = SCREENS_TEXT.linkNeeded;
    }
    setErrors(next);
    if (Object.keys(next).length > 0) {
      return;
    }
    const base: MobileTile = tile ?? {
      key: newScreenKey(),
      title: "",
      subtitle: "",
      icon,
      kind,
      enabled: true,
      link: null,
      items: [],
      rows: [],
      formId: null,
    };
    onApply({
      ...base,
      title: trimmed,
      subtitle: subtitle.trim(),
      icon,
      kind: custom ? kind : base.kind,
      link: custom && kind === "link" ? link.trim() : null,
    });
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      title={adding ? "Add custom screen" : `Edit ${tile.title}`}
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" onClick={apply}>
            {adding ? "Add screen" : "Apply"}
          </Button>
        </>
      }
    >
      <Field
        label="Title"
        help={`Up to ${String(MOBILE_HOME_LIMITS.tileTitle)} characters.`}
        {...(errors.title !== undefined ? { error: errors.title } : {})}
      >
        <Input
          value={title}
          onChange={(event) => {
            setTitle(event.target.value);
          }}
        />
      </Field>
      <Field
        label="Subtitle"
        help={`Up to ${String(MOBILE_HOME_LIMITS.tileSubtitle)} characters.`}
        {...(errors.subtitle !== undefined ? { error: errors.subtitle } : {})}
      >
        <Input
          value={subtitle}
          onChange={(event) => {
            setSubtitle(event.target.value);
          }}
        />
      </Field>
      <Field label="Icon">
        <Select
          value={icon}
          onChange={(event) => {
            setIcon(event.target.value);
          }}
        >
          {MOBILE_TILE_ICONS.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </Select>
      </Field>
      {custom && (
        <RadioCards
          legend="Screen type"
          name="mobile-tile-kind"
          value={kind}
          disabled={locked}
          onChange={(value) => {
            setKind(value);
          }}
          options={CUSTOM_KINDS}
        />
      )}
      {custom && locked && (
        <p className="m-0 text-[13px] text-muted-foreground">
          This screen has content, so its type cannot change. Delete its content first.
        </p>
      )}
      {custom && kind === "link" && (
        <Field
          label="Website address"
          help="Starts with http:// or https://"
          {...(errors.link !== undefined ? { error: errors.link } : {})}
        >
          <Input
            type="url"
            value={link}
            onChange={(event) => {
              setLink(event.target.value);
            }}
          />
        </Field>
      )}
    </Dialog>
  );
}
