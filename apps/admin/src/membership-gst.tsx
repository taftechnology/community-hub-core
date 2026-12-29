import { Alert, Switch } from "@community-hub/ui";
import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";

import { type MembershipSettings, savePricesIncludeGst } from "./membership-api";
import { useMembershipWrites } from "./membership-writes";
import { usePeopleAccess } from "./people-access";

// "Our prices include GST". It is saved as soon as it is changed. Turning it on needs an ABN in the
// giving settings; it can always be turned off.

const TEXT = {
  help: "When this is on, receipts are headed “Tax invoice” and show the GST.",
  noAbn: "To turn this on, someone who manages the giving settings must add your ABN there.",
  addAbn: "To turn this on, add your ABN in the giving settings",
  refused: "Add your ABN in the giving settings before you turn this on.",
  failed: "The GST setting could not be saved. Try again.",
  saved: "GST setting saved.",
} as const;

export function GstSwitch({
  slug,
  settings,
  onSaved,
}: {
  readonly slug: string;
  readonly settings: MembershipSettings;
  /** Reads the setting again. */
  readonly onSaved: () => void;
}) {
  const writes = useMembershipWrites();
  const { access } = usePeopleAccess();
  const mayOpenSettings =
    access.permissions["giving.settings"] === true && access.entitlements["module.giving"] === true;
  const helpId = useId();
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const alive = useRef(true);
  const inFlight = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const needsAbn = !settings.pricesIncludeGst && !settings.hasAbn;
  // Said with aria-disabled, and refused in `save`: a disabled control would drop the focus.
  const off = saving || writes.writesOff || needsAbn;

  async function save(pricesIncludeGst: boolean) {
    if (inFlight.current || writes.writesOff || needsAbn) {
      return;
    }
    inFlight.current = true;
    setSaving(true);
    setMessage("");
    setProblem(null);
    const outcome = await savePricesIncludeGst(slug, pricesIncludeGst, () => alive.current);
    if (outcome.kind === "stale") {
      return;
    }
    inFlight.current = false;
    setSaving(false);
    if (outcome.kind === "ok") {
      setMessage(TEXT.saved);
      onSaved();
      return;
    }
    if (outcome.kind === "failed" && outcome.error === "abn_missing") {
      setProblem(TEXT.refused);
      onSaved();
      return;
    }
    setProblem(writes.explain(outcome, TEXT.failed, { gone: TEXT.failed }));
  }

  return (
    <div className="grid justify-items-start gap-1">
      <Switch
        label="Our prices include GST"
        aria-describedby={helpId}
        checked={settings.pricesIncludeGst}
        aria-disabled={off || undefined}
        className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
        onChange={(event) => {
          void save(event.target.checked);
        }}
      />
      <p id={helpId} className="m-0 text-sm text-muted-foreground">
        {TEXT.help}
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
      <div role="status" aria-live="polite" className="text-sm font-medium text-primary-ink">
        {message}
      </div>
      {problem !== null ? <Alert variant="destructive">{problem}</Alert> : null}
    </div>
  );
}
