import {
  MOBILE_HOME_LIMITS,
  MOBILE_NAV_ACTION_LABELS,
  MOBILE_NAV_ACTIONS,
  MOBILE_NAV_ICONS,
  type MobileNavAction,
  type MobileNavItem,
} from "@community-hub/contracts/mobile-home";
import {
  Alert,
  Button,
  ConfirmDialog,
  Dialog,
  Field,
  Input,
  Panel,
  Select,
  Switch,
} from "@community-hub/ui";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { saveMobileHome } from "./mobile-home-api";
import { MOBILE_TEXT, moved, randomId, type TabProps } from "./mobile-home-model";
import { useMoveButtons } from "./mobile-home-reorder";
import { useWritesOff } from "./writes-off";

// The Navigation tab: the app's bottom bar. At most six items; each has a label, an icon, an action
// and an on/off switch. With no items the app shows its default bar. Saving sends only the bar.

export const NAV_TEXT = {
  empty: "With no items, the app shows the default bar.",
  full: `The bar holds at most ${String(MOBILE_HOME_LIMITS.navItems)} items.`,
} as const;

export function NavigationTab({ slug, home, onSaved, onReload, onDirtyChange }: TabProps) {
  const [baseline, setBaseline] = useState<MobileNavItem[]>(() => home.navigation);
  const [items, setItems] = useState<MobileNavItem[]>(() => home.navigation);
  const [editing, setEditing] = useState<{ key: string | null } | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const { writesOff, refused } = useWritesOff();
  const noticeRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const dirty = JSON.stringify(items) !== JSON.stringify(baseline);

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
    items,
    (item) => item.key,
    (item) => item.label || "this item",
    (index, by) => {
      setSaved(false);
      setItems((previous) => moved(previous, index, by));
    },
  );

  function change(next: (previous: MobileNavItem[]) => MobileNavItem[]) {
    setSaved(false);
    setItems(next);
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
    const outcome = await saveMobileHome(slug, {
      tab: "navigation",
      version: home.version,
      navigation: items,
    });
    if (!mounted.current) {
      return;
    }
    setBusy(false);
    if (outcome.kind === "ok") {
      setBaseline(outcome.data.navigation);
      setItems(outcome.data.navigation);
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

  const summary = Object.entries(errors).map(([key, text]) => {
    const match = /^navigation\.(\d+)\./.exec(key);
    const item = match ? items[Number(match[1])] : undefined;
    return item ? `${item.label || "An item"}: ${text}` : text;
  });
  const editingItem =
    editing?.key != null ? items.find((item) => item.key === editing.key) : undefined;
  const deletingItem = deleting !== null ? items.find((item) => item.key === deleting) : undefined;
  const atLimit = items.length >= MOBILE_HOME_LIMITS.navItems;

  return (
    <Panel
      title="Bottom navigation"
      description="The bar at the bottom of the app, in the order it shows."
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
            Add item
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
        {atLimit && <p className="m-0 text-[13px] text-muted-foreground">{NAV_TEXT.full}</p>}
        {items.length === 0 && <p className="m-0 text-muted-foreground">{NAV_TEXT.empty}</p>}
        <ul aria-label="Navigation items" className="m-0 grid list-none gap-2 p-0">
          {items.map((item, index) => (
            <li
              key={item.key}
              className="grid gap-2 rounded-lg border border-border bg-card p-3 text-foreground"
            >
              <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
                <div className="min-w-0">
                  <p className="m-0 break-words text-[15px] font-semibold">{item.label}</p>
                  <p className="m-0 break-words text-[13px] text-muted-foreground">
                    {item.icon} · {MOBILE_NAV_ACTION_LABELS[item.action as MobileNavAction]}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Switch
                    label="Show"
                    disabled={writesOff}
                    aria-label={`Show ${item.label}`}
                    checked={item.enabled}
                    onChange={(event) => {
                      change((previous) =>
                        previous.map((entry) =>
                          entry.key === item.key
                            ? { ...entry, enabled: event.target.checked }
                            : entry,
                        ),
                      );
                    }}
                  />
                  {writesOff ? null : moveButtons(index)}
                </div>
              </div>
              <div className="flex flex-wrap gap-2" hidden={writesOff}>
                <Button
                  type="button"
                  variant="outline"
                  aria-label={`Edit ${item.label}`}
                  onClick={() => {
                    setEditing({ key: item.key });
                  }}
                >
                  Edit
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  aria-label={`Delete ${item.label}`}
                  onClick={() => {
                    setDeleting(item.key);
                  }}
                >
                  Delete
                </Button>
              </div>
            </li>
          ))}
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
        <NavItemDialog
          key={editing.key ?? "new"}
          item={editingItem ?? null}
          onClose={() => {
            setEditing(null);
          }}
          onApply={(item) => {
            if (editingItem === undefined) {
              if (items.length < MOBILE_HOME_LIMITS.navItems) {
                change((previous) => [...previous, item]);
              }
            } else {
              change((previous) =>
                previous.map((entry) => (entry.key === item.key ? item : entry)),
              );
            }
            setEditing(null);
          }}
        />
      )}
      <ConfirmDialog
        open={deletingItem !== undefined}
        onOpenChange={(open) => {
          if (!open) {
            setDeleting(null);
          }
        }}
        title={`Delete ${deletingItem?.label ?? "this item"}?`}
        description="It is removed from the bar when you save."
        confirmLabel="Delete item"
        cancelLabel="Keep item"
        tone="danger"
        onConfirm={() => {
          const key = deleting;
          change((previous) => previous.filter((entry) => entry.key !== key));
          setDeleting(null);
        }}
      />
    </Panel>
  );
}

function NavItemDialog(props: {
  item: MobileNavItem | null;
  onClose: () => void;
  onApply: (item: MobileNavItem) => void;
}) {
  const { item, onClose, onApply } = props;
  const [label, setLabel] = useState(item?.label ?? "");
  const [icon, setIcon] = useState(item?.icon ?? MOBILE_NAV_ICONS[0]);
  const [action, setAction] = useState(item?.action ?? MOBILE_NAV_ACTIONS[0]);
  const [error, setError] = useState<string | null>(null);

  function apply() {
    const trimmed = label.trim();
    if (trimmed === "") {
      setError("Enter a label");
      return;
    }
    if (trimmed.length > MOBILE_HOME_LIMITS.navLabel) {
      setError(`Use ${String(MOBILE_HOME_LIMITS.navLabel)} characters or fewer`);
      return;
    }
    onApply({
      key: item?.key ?? randomId("nav_"),
      label: trimmed,
      icon,
      action,
      enabled: item?.enabled ?? true,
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
      title={item === null ? "Add item" : `Edit ${item.label}`}
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" onClick={apply}>
            {item === null ? "Add" : "Apply"}
          </Button>
        </>
      }
    >
      <Field
        label="Label"
        help={`Up to ${String(MOBILE_HOME_LIMITS.navLabel)} characters.`}
        {...(error !== null ? { error } : {})}
      >
        <Input
          value={label}
          onChange={(event) => {
            setLabel(event.target.value);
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
          {MOBILE_NAV_ICONS.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Action">
        <Select
          value={action}
          onChange={(event) => {
            setAction(event.target.value);
          }}
        >
          {MOBILE_NAV_ACTIONS.map((name) => (
            <option key={name} value={name}>
              {MOBILE_NAV_ACTION_LABELS[name]}
            </option>
          ))}
        </Select>
      </Field>
    </Dialog>
  );
}
