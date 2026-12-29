import { Alert, Button, Field, Panel, Skeleton, Switch, Textarea } from "@community-hub/ui";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";

import { usePeopleAccess } from "./people-access";
import {
  MAX_PICKUP_TEXT,
  MESSAGES,
  readSettings,
  saveSettings,
  type ShopSettings,
} from "./shop-api";
import { useShopWrites } from "./shop-writes";

// The Settings tab: how buyers collect their order, and "Our prices include GST". The switch is
// saved as soon as it is changed. Turning it on needs an ABN in the giving settings; it can always
// be turned off.

const TEXT = {
  loadFailed: "Couldn't load the settings. Try again.",
  pickupLabel: "How buyers collect their order",
  pickupHelp: "Shown before paying, on the receipt and in the Ready to collect email.",
  noPickup: "The shop can't take orders until the pick-up text is filled in.",
  pickupSaved: "Pick-up text saved.",
  pickupFailed: "The pick-up text could not be saved. Try again.",
  pickupNoAbn:
    "The pick-up text was not saved. GST is on and there is no ABN: turn GST off, or add your ABN.",
  gstHelp: "When this is on, receipts are headed “Tax invoice” and show the GST.",
  noAbn: "To turn this on, someone who manages the giving settings must add your ABN there.",
  addAbn: "To turn this on, add your ABN in the giving settings",
  refused: "Add your ABN in the giving settings before you turn this on.",
  gstSaved: "GST setting saved.",
  gstFailed: "The GST setting could not be saved. Try again.",
} as const;

type Load =
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ready"; readonly settings: ShopSettings };

export function SettingsTab({
  slug,
  draft,
  onDraft,
}: {
  readonly slug: string;
  /** The pick-up text as typed and not saved, or null. */
  readonly draft: string | null;
  readonly onDraft: (draft: string | null) => void;
}) {
  const writes = useShopWrites();
  const { access } = usePeopleAccess();
  const mayOpenSettings =
    access.permissions["giving.settings"] === true && access.entitlements["module.giving"] === true;
  const helpId = useId();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [pickupProblem, setPickupProblem] = useState<string | null>(null);
  const [gstProblem, setGstProblem] = useState<string | null>(null);
  const alive = useRef(true);
  const inFlight = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    let current = true;
    void (async () => {
      const outcome = await readSettings(slug, () => current);
      if (outcome.kind === "stale") {
        return;
      }
      setLoad(
        outcome.kind === "ok"
          ? { kind: "ready", settings: outcome.data }
          : {
              kind: "error",
              message: outcome.kind === "unavailable" ? MESSAGES.offline : TEXT.loadFailed,
            },
      );
    })();
    return () => {
      current = false;
    };
  }, [slug, reloadKey]);

  if (load.kind !== "ready") {
    return load.kind === "loading" ? (
      <div role="status" aria-live="polite">
        <span className="sr-only">Loading settings</span>
        <Skeleton />
      </div>
    ) : (
      <div className="flex flex-col items-start gap-3">
        <Alert variant="warning">{load.message}</Alert>
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            setLoad({ kind: "loading" });
            setReloadKey((key) => key + 1);
          }}
        >
          Retry
        </Button>
      </div>
    );
  }

  const { settings } = load;
  const needsAbn = !settings.pricesIncludeGst && !settings.hasAbn;
  // Said with aria-disabled, and refused in `saveGst`: a disabled control would drop the focus.
  const gstOff = saving || writes.writesOff || needsAbn;

  async function save(
    next: { pickupText: string | null; pricesIncludeGst: boolean },
    part: "pickup" | "gst",
  ) {
    inFlight.current = true;
    setSaving(true);
    setMessage("");
    setPickupProblem(null);
    setGstProblem(null);
    const outcome = await saveSettings({ communitySlug: slug, ...next }, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setSaving(false);
    const say = part === "pickup" ? setPickupProblem : setGstProblem;
    if (outcome.kind === "ok") {
      setMessage(part === "pickup" ? TEXT.pickupSaved : TEXT.gstSaved);
      if (part === "pickup") {
        onDraft(null);
      }
      setLoad({ kind: "ready", settings: { ...settings, ...next } });
      setReloadKey((key) => key + 1);
      return;
    }
    if (outcome.kind === "failed" && outcome.error === "abn_missing") {
      say(part === "pickup" ? TEXT.pickupNoAbn : TEXT.refused);
      setReloadKey((key) => key + 1);
      return;
    }
    const failed = part === "pickup" ? TEXT.pickupFailed : TEXT.gstFailed;
    say(writes.explain(outcome, failed, { gone: failed }));
  }

  function savePickup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current || writes.writesOff) {
      return;
    }
    const text = (draft ?? settings.pickupText ?? "").trim();
    void save(
      { pickupText: text === "" ? null : text, pricesIncludeGst: settings.pricesIncludeGst },
      "pickup",
    );
  }

  return (
    <div className="flex max-w-2xl flex-col gap-4">
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {settings.pickupText === null ? <Alert variant="warning">{TEXT.noPickup}</Alert> : null}
      <Panel>
        <form noValidate onSubmit={savePickup} className="grid justify-items-start gap-3">
          <Field label={TEXT.pickupLabel} help={TEXT.pickupHelp} className="w-full">
            <Textarea
              value={draft ?? settings.pickupText ?? ""}
              maxLength={MAX_PICKUP_TEXT}
              onChange={(event) => {
                onDraft(event.target.value);
              }}
            />
          </Field>
          {pickupProblem !== null ? <Alert variant="destructive">{pickupProblem}</Alert> : null}
          <Button type="submit" disabled={saving || writes.writesOff} focusableWhenDisabled>
            Save
          </Button>
        </form>
      </Panel>
      <Panel>
        <div className="grid justify-items-start gap-1">
          <Switch
            label="Our prices include GST"
            aria-describedby={helpId}
            checked={settings.pricesIncludeGst}
            aria-disabled={gstOff || undefined}
            className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            onChange={(event) => {
              if (!inFlight.current && !writes.writesOff && !needsAbn) {
                void save(
                  { pickupText: settings.pickupText, pricesIncludeGst: event.target.checked },
                  "gst",
                );
              }
            }}
          />
          <p id={helpId} className="m-0 text-sm text-muted-foreground">
            {TEXT.gstHelp}
          </p>
          {needsAbn ? (
            <p className="m-0 text-sm text-foreground">
              {mayOpenSettings ? (
                <Link
                  to="/giving/settings"
                  className="inline-block py-1 font-semibold text-primary-ink underline"
                >
                  {TEXT.addAbn}
                </Link>
              ) : (
                TEXT.noAbn
              )}
            </p>
          ) : null}
          {gstProblem !== null ? <Alert variant="destructive">{gstProblem}</Alert> : null}
        </div>
      </Panel>
    </div>
  );
}
