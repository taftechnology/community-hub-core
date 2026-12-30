import { Alert, Button, Field, Input, Panel, Select, Textarea } from "@community-hub/ui";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { useCommunity } from "./community";
import {
  DENOMINATIONS,
  type FieldKey,
  getCommunityInfo,
  type InfoProfile,
  type InfoSaveInput,
  saveCommunityInfo,
} from "./community-info-api";
import { completeUpload, requestUpload, sendToStore, UPLOAD_FAILED } from "./file-upload";
import { usePeopleAccess } from "./people-access";
import { useWritesOff } from "./writes-off";

// Settings -> General Settings -> Community Info: the details a community gives about itself. It
// shows only to a person holding settings.manage. A first visit has no row yet, so the screen
// offers "Add details" with the Site Title starting from the name Community Hub support set.

const TEXT = {
  officeHint:
    "Use the office's details, not a person's. These may later appear in the app and on the website.",
  childHint: "Do not use a photo of a child.",
  appHint: "These show in the Parish Hub app.",
  loading: "Loading community information",
  loadFailed: "The community information could not be loaded.",
  saveFailed: "The details could not be saved. Try again.",
  checkFields: "The details could not be saved. Check the fields and try again.",
  conflict: "Someone else changed these details. Reload to see their changes.",
  empty: "No community information yet",
  notSet: "Not set",
} as const;

export const LOGO_PURPOSE = "community_logo";
export const LOGO_MAX_BYTES = 2_097_152;
const LOGO_TYPES: readonly string[] = ["image/png", "image/jpeg", "image/webp"];
const LOGO_TYPE_ERROR = "The logo must be a PNG, JPEG or WebP image";
const LOGO_SIZE_ERROR = "The logo must be 2 MB or smaller";

const AUSTRALIAN_FIRST: readonly string[] = [
  "Australia/Sydney",
  "Australia/Melbourne",
  "Australia/Brisbane",
  "Australia/Adelaide",
  "Australia/Perth",
  "Australia/Darwin",
  "Australia/Hobart",
];

function browserZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** Australian zones first, then the rest; the saved and browser zones are always present. */
export function zoneChoices(extra: readonly string[]): string[] {
  let all: string[] = [];
  try {
    all = (Intl as unknown as { supportedValuesOf(key: string): string[] }).supportedValuesOf(
      "timeZone",
    );
  } catch {
    all = [];
  }
  const rest = all.filter((zone) => !AUSTRALIAN_FIRST.includes(zone));
  const known = new Set([...AUSTRALIAN_FIRST, ...rest]);
  const missing = extra.filter((zone) => zone !== "" && !known.has(zone));
  return [...AUSTRALIAN_FIRST, ...missing, ...rest];
}

function localTime(zone: string): string {
  try {
    return new Intl.DateTimeFormat("en-AU", {
      timeZone: zone,
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date());
  } catch {
    return "";
  }
}

function zoneLabel(zone: string): string {
  const time = localTime(zone);
  const name = zone.replaceAll("_", " ");
  return time === "" ? name : `${name} (${time} now)`;
}

interface Values {
  readonly siteTitle: string;
  readonly siteDescription: string;
  readonly denomination: string;
  readonly missionStatement: string;
  readonly description: string;
  readonly physicalAddress: string;
  readonly mailingAddress: string;
  readonly phone: string;
  readonly emergencyPhone: string;
  readonly fax: string;
  readonly generalEmail: string;
  readonly website: string;
  readonly timeZone: string;
}

const text = (value: string | null): string => value ?? "";
const orNull = (value: string): string | null => (value.trim() === "" ? null : value.trim());

function valuesOf(profile: InfoProfile | null, opsName: string | null): Values {
  return {
    siteTitle: profile?.siteTitle ?? opsName ?? "",
    siteDescription: text(profile?.siteDescription ?? null),
    denomination: text(profile?.denomination ?? null),
    missionStatement: text(profile?.missionStatement ?? null),
    description: text(profile?.description ?? null),
    physicalAddress: text(profile?.physicalAddress ?? null),
    mailingAddress: text(profile?.mailingAddress ?? null),
    phone: text(profile?.phone ?? null),
    emergencyPhone: text(profile?.emergencyPhone ?? null),
    fax: text(profile?.fax ?? null),
    generalEmail: text(profile?.generalEmail ?? null),
    website: text(profile?.website ?? null),
    timeZone: profile?.timeZone ?? browserZone(),
  };
}

const READ_ROWS: ReadonlyArray<readonly [string, keyof InfoProfile]> = [
  ["Site Title", "siteTitle"],
  ["Site Description", "siteDescription"],
  ["Denomination", "denomination"],
  ["Mission statement", "missionStatement"],
  ["Description", "description"],
  ["Physical address", "physicalAddress"],
  ["Mailing address", "mailingAddress"],
  ["Phone", "phone"],
  ["Emergency phone", "emergencyPhone"],
  ["Fax", "fax"],
  ["General email", "generalEmail"],
  ["Website", "website"],
];

type Screen =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "read"; readonly profile: InfoProfile | null; readonly opsName: string | null }
  | {
      readonly kind: "edit";
      readonly profile: InfoProfile | null;
      readonly opsName: string | null;
    };

export function CommunityInfoPanel() {
  const { slug, version } = useCommunity();
  const { access } = usePeopleAccess();
  const allowed = access.permissions["settings.manage"] === true;
  const [screen, setScreen] = useState<Screen>({ kind: "loading" });
  const [reloads, setReloads] = useState(0);

  useEffect(() => {
    if (!allowed || !slug) {
      return undefined;
    }
    let current = true;
    setScreen({ kind: "loading" });
    void getCommunityInfo(slug).then((outcome) => {
      if (!current) {
        return;
      }
      setScreen(
        outcome.kind === "ok"
          ? { kind: "read", profile: outcome.data.profile, opsName: outcome.data.opsName }
          : { kind: "failed" },
      );
    });
    return () => {
      current = false;
    };
  }, [allowed, slug, version, reloads]);

  if (!allowed || !slug) {
    return null;
  }

  return (
    <Panel title="Community Info" level={2}>
      {screen.kind === "loading" && <p role="status">{TEXT.loading}</p>}
      {screen.kind === "failed" && (
        <div className="grid gap-3">
          <Alert live="polite" variant="destructive">
            {TEXT.loadFailed}
          </Alert>
          <div>
            <Button
              type="button"
              onClick={() => {
                setReloads((n) => n + 1);
              }}
            >
              Retry
            </Button>
          </div>
        </div>
      )}
      {screen.kind === "read" && (
        <ReadView
          profile={screen.profile}
          onEdit={() => {
            setScreen({ kind: "edit", profile: screen.profile, opsName: screen.opsName });
          }}
        />
      )}
      {screen.kind === "edit" && (
        <EditForm
          key={screen.profile?.version ?? "new"}
          slug={slug}
          profile={screen.profile}
          opsName={screen.opsName}
          onCancel={() => {
            setReloads((n) => n + 1);
          }}
          onSaved={(profile) => {
            setScreen({ kind: "read", profile, opsName: screen.opsName });
          }}
        />
      )}
    </Panel>
  );
}

function ReadView({ profile, onEdit }: { profile: InfoProfile | null; onEdit: () => void }) {
  const { writesOff } = useWritesOff();
  if (profile === null) {
    return (
      <div className="grid gap-3">
        <p className="m-0 font-semibold">{TEXT.empty}</p>
        <p className="m-0 text-sm text-muted-foreground">{TEXT.officeHint}</p>
        {writesOff ? null : (
          <div>
            <Button type="button" onClick={onEdit}>
              Add details
            </Button>
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="grid gap-4">
      {profile.logoUrl !== null && (
        <img
          src={profile.logoUrl}
          alt={`${profile.siteTitle} logo`}
          className="h-16 w-auto max-w-full object-contain"
          height={64}
        />
      )}
      <dl className="m-0 grid gap-3 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)]">
        {READ_ROWS.map(([label, key]) => {
          const value = profile[key];
          return (
            <div key={key} className="contents">
              <dt className="font-semibold">{label}</dt>
              <dd className="m-0 min-w-0 whitespace-pre-line break-words">
                {typeof value === "string" && value !== "" ? value : TEXT.notSet}
              </dd>
            </div>
          );
        })}
        <div className="contents">
          <dt className="font-semibold">Time zone</dt>
          <dd className="m-0">{profile.timeZone.replaceAll("_", " ")}</dd>
        </div>
      </dl>
      {writesOff ? null : (
        <div>
          <Button type="button" onClick={onEdit}>
            Edit details
          </Button>
        </div>
      )}
    </div>
  );
}

interface LogoState {
  readonly fileId: string | null;
  readonly url: string | null;
}

function EditForm(props: {
  slug: string;
  profile: InfoProfile | null;
  opsName: string | null;
  onCancel: () => void;
  onSaved: (profile: InfoProfile) => void;
}) {
  const { slug, profile, opsName, onCancel, onSaved } = props;
  const { writesOff, refused } = useWritesOff();
  const [values, setValues] = useState<Values>(() => valuesOf(profile, opsName));
  const [logo, setLogo] = useState<LogoState>({
    fileId: profile?.logoFileId ?? null,
    url: profile?.logoUrl ?? null,
  });
  const [errors, setErrors] = useState<Partial<Record<FieldKey, string>>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A save that did not go through puts its message in view beside the Save button, which on this
  // long form is far below the fields.
  useEffect(() => {
    if (conflict || message !== null) {
      noticeRef.current?.focus();
    }
  }, [conflict, message]);

  function set<K extends keyof Values>(key: K, value: string) {
    setValues((previous) => ({ ...previous, [key]: value }));
  }

  async function chooseLogo(file: File) {
    setErrors({});
    if (!LOGO_TYPES.includes(file.type)) {
      setErrors((previous) => ({ ...previous, logo: LOGO_TYPE_ERROR }));
      return;
    }
    if (file.size <= 0 || file.size > LOGO_MAX_BYTES) {
      setErrors((previous) => ({ ...previous, logo: LOGO_SIZE_ERROR }));
      return;
    }
    setUploading(true);
    try {
      const asked = await requestUpload(slug, file, LOGO_PURPOSE);
      if (asked.kind !== "ok") {
        if (asked.kind === "rejected") {
          // A 402 reads billing again; the words are already the shared ones.
          refused({ status: asked.status ?? 0 });
          throw new Error(asked.message);
        }
        throw new Error(UPLOAD_FAILED);
      }
      const sent = await sendToStore(asked.data, file, () => undefined).result;
      if (sent !== "sent") {
        throw new Error(UPLOAD_FAILED);
      }
      const done = await completeUpload(slug, asked.data.uploadId);
      if (done.kind !== "ok") {
        if (done.kind === "rejected") {
          refused({ status: done.status ?? 0 });
          throw new Error(done.message);
        }
        throw new Error(UPLOAD_FAILED);
      }
      if (mounted.current) {
        setLogo({ fileId: done.data.fileId, url: URL.createObjectURL(file) });
      }
    } catch (error) {
      if (mounted.current) {
        setErrors((previous) => ({
          ...previous,
          logo: error instanceof Error ? error.message : UPLOAD_FAILED,
        }));
      }
    } finally {
      if (mounted.current) {
        setUploading(false);
      }
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || uploading || writesOff) {
      return;
    }
    setBusy(true);
    setMessage(null);
    setErrors({});
    const input: InfoSaveInput = {
      version: profile?.version ?? null,
      siteTitle: values.siteTitle.trim(),
      siteDescription: orNull(values.siteDescription),
      denomination: orNull(values.denomination),
      missionStatement: orNull(values.missionStatement),
      description: orNull(values.description),
      physicalAddress: orNull(values.physicalAddress),
      mailingAddress: orNull(values.mailingAddress),
      phone: orNull(values.phone),
      emergencyPhone: orNull(values.emergencyPhone),
      fax: orNull(values.fax),
      generalEmail: orNull(values.generalEmail),
      website: orNull(values.website),
      timeZone: values.timeZone,
      logoFileId: logo.fileId,
    };
    const outcome = await saveCommunityInfo(slug, input);
    if (!mounted.current) {
      return;
    }
    setBusy(false);
    if (outcome.kind === "ok") {
      onSaved(outcome.data);
    } else if (outcome.kind === "invalid") {
      setErrors(outcome.fields);
      setMessage(TEXT.checkFields);
    } else if (outcome.kind === "conflict") {
      setConflict(true);
    } else {
      setMessage((outcome.kind === "failed" ? refused(outcome) : null) ?? TEXT.saveFailed);
    }
  }

  const zones = zoneChoices([values.timeZone, browserZone()]);
  const err = (key: FieldKey) => (errors[key] !== undefined ? { error: errors[key] } : {});

  return (
    <form
      className="grid gap-4"
      noValidate
      onSubmit={(event) => {
        void submit(event);
      }}
    >
      <p className="m-0 text-sm text-muted-foreground">{TEXT.officeHint}</p>
      <Field label="Site Title" {...err("siteTitle")}>
        <Input
          value={values.siteTitle}
          onChange={(e) => {
            set("siteTitle", e.target.value);
          }}
        />
      </Field>
      <Field label="Site Description" {...err("siteDescription")}>
        <Textarea
          rows={2}
          value={values.siteDescription}
          onChange={(e) => {
            set("siteDescription", e.target.value);
          }}
        />
      </Field>
      <Field label="Denomination" {...err("denomination")}>
        <Select
          value={values.denomination}
          onChange={(e) => {
            set("denomination", e.target.value);
          }}
        >
          <option value="">Not set</option>
          {DENOMINATIONS.map((d) => (
            <option key={d} value={d}>
              {d}
            </option>
          ))}
        </Select>
      </Field>
      <Field label="Mission statement" {...err("missionStatement")}>
        <Textarea
          rows={3}
          value={values.missionStatement}
          onChange={(e) => {
            set("missionStatement", e.target.value);
          }}
        />
      </Field>
      <Field label="Description" {...err("description")}>
        <Textarea
          rows={4}
          value={values.description}
          onChange={(e) => {
            set("description", e.target.value);
          }}
        />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Physical address" {...err("physicalAddress")}>
          <Textarea
            rows={3}
            value={values.physicalAddress}
            onChange={(e) => {
              set("physicalAddress", e.target.value);
            }}
          />
        </Field>
        <Field label="Phone" {...err("phone")}>
          <Input
            type="tel"
            value={values.phone}
            onChange={(e) => {
              set("phone", e.target.value);
            }}
          />
        </Field>
        <Field label="Emergency phone" {...err("emergencyPhone")}>
          <Input
            type="tel"
            value={values.emergencyPhone}
            onChange={(e) => {
              set("emergencyPhone", e.target.value);
            }}
          />
        </Field>
        <Field label="General email" {...err("generalEmail")}>
          <Input
            type="email"
            value={values.generalEmail}
            onChange={(e) => {
              set("generalEmail", e.target.value);
            }}
          />
        </Field>
        <p className="m-0 text-[13px] text-muted-foreground sm:col-span-2">{TEXT.appHint}</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Mailing address" {...err("mailingAddress")}>
          <Textarea
            rows={3}
            value={values.mailingAddress}
            onChange={(e) => {
              set("mailingAddress", e.target.value);
            }}
          />
        </Field>
        <Field label="Fax" {...err("fax")}>
          <Input
            type="tel"
            value={values.fax}
            onChange={(e) => {
              set("fax", e.target.value);
            }}
          />
        </Field>
      </div>
      <Field label="Website" help="Starts with http:// or https://" {...err("website")}>
        <Input
          type="url"
          value={values.website}
          onChange={(e) => {
            set("website", e.target.value);
          }}
        />
      </Field>
      <Field label="Time zone" {...err("timeZone")}>
        <Select
          value={values.timeZone}
          onChange={(e) => {
            set("timeZone", e.target.value);
          }}
        >
          {zones.map((zone) => (
            <option key={zone} value={zone}>
              {zoneLabel(zone)}
            </option>
          ))}
        </Select>
      </Field>

      <div className="grid gap-2">
        <span className="text-[15px] font-semibold">Logo</span>
        {logo.url !== null && (
          <img
            src={logo.url}
            alt="Current logo"
            className="h-16 w-auto max-w-full object-contain"
            height={64}
          />
        )}
        <p className="m-0 text-[13px] text-muted-foreground">
          {TEXT.childHint} PNG, JPEG or WebP, up to 2 MB.
        </p>
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          className="sr-only"
          aria-label="Logo file"
          tabIndex={-1}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) {
              void chooseLogo(file);
            }
          }}
        />
        <div className="flex flex-wrap gap-2" hidden={writesOff}>
          <Button
            type="button"
            disabled={uploading}
            onClick={() => {
              fileRef.current?.click();
            }}
          >
            {uploading ? "Uploading" : logo.fileId === null ? "Upload logo" : "Replace logo"}
          </Button>
          {logo.fileId !== null && (
            <Button
              type="button"
              variant="outline"
              disabled={uploading}
              onClick={() => {
                setLogo({ fileId: null, url: null });
              }}
            >
              Remove logo
            </Button>
          )}
        </div>
        {errors.logo !== undefined && (
          <p role="alert" className="m-0 text-[13px] text-destructive">
            {errors.logo}
          </p>
        )}
      </div>

      <div ref={noticeRef} tabIndex={-1} className="grid gap-2 outline-none empty:hidden">
        {conflict && (
          <Alert live="assertive" variant="destructive">
            <span>{TEXT.conflict}</span>{" "}
            <Button type="button" onClick={onCancel}>
              Reload
            </Button>
          </Alert>
        )}
        {message !== null && !conflict && (
          <Alert live="assertive" variant="destructive">
            {message}
          </Alert>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        {writesOff ? null : (
          <Button type="submit" disabled={busy || uploading}>
            Save
          </Button>
        )}
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
