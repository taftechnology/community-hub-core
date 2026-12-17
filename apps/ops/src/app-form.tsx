import { useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { Button, Checkbox, Field, Input, Panel } from "@community-hub/ui";
import {
  APP_KEY_PATTERN,
  APP_VERSION_PATTERN,
  type OpsAppDetail,
} from "@community-hub/contracts/app-registry";

import { useAuthState } from "./auth-state.js";
import { isCommunityTypeList, type CommunityType } from "./community-data.js";
import {
  APP_ALIAS_TAKEN_MESSAGE,
  APP_ALIASES_HINT,
  APP_ALIASES_INVALID_MESSAGE,
  APP_ALIASES_LABEL,
  APP_ANDROID_LABEL,
  APP_BUNDLE_INVALID_MESSAGE,
  APP_CREATE_LABEL,
  APP_CREATED_MESSAGE,
  APP_IOS_LABEL,
  APP_KEY_HINT,
  APP_KEY_INVALID_MESSAGE,
  APP_KEY_LABEL,
  APP_KEY_TAKEN_MESSAGE,
  APP_MIN_VERSION_HINT,
  APP_MIN_VERSION_INVALID_MESSAGE,
  APP_MIN_VERSION_LABEL,
  APP_MODE_DIRECTORY,
  APP_MODE_LABEL,
  APP_NAME_INVALID_MESSAGE,
  APP_NAME_LABEL,
  APP_NEW_DESCRIPTION,
  APP_NEW_HEADING,
  APP_PUSH_HINT,
  APP_PUSH_LABEL,
  APP_REGION_LABEL,
  APP_REGION_VALUE,
  APP_SAVE_LABEL,
  APP_SAVED_MESSAGE,
  APP_SETTINGS_HEADING,
  APP_SETTINGS_READ_ONLY_DESCRIPTION,
  APP_TYPE_UNKNOWN_MESSAGE,
  APP_TYPES_INVALID_MESSAGE,
  APP_TYPES_LEGEND,
  APP_VERSION_CONFLICT_MESSAGE,
  APP_VERTICAL_INVALID_MESSAGE,
  APP_VERTICAL_LABEL,
  BAD_REQUEST_MESSAGE,
  FORBIDDEN_MESSAGE,
  GENERIC_ERROR_MESSAGE,
  LOST_ANSWER_MESSAGE,
  TICKET_HINT,
  TICKET_INVALID_MESSAGE,
  TICKET_LABEL,
  UNAVAILABLE_MESSAGE,
} from "./messages.js";
import { errorProp, NoticeAlert, useNotice } from "./notice.js";
import { errorCode, TICKET_PATTERN } from "./operator-form.js";

const TYPES_PATH = "/v1/ops/community-types/list";
const CREATE_PATH = "/v1/ops/apps/create";
const UPDATE_PATH = "/v1/ops/apps/update";

const VERTICAL_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
const BUNDLE_PATTERN = /^[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9-]*)+$/;

type Errors = Partial<
  Record<
    "key" | "name" | "aliases" | "types" | "vertical" | "ios" | "android" | "minVersion" | "ticket",
    string
  >
>;

export type AppFormProps = {
  // Without an app the form creates one.
  app?: OpsAppDetail;
  // A support operator reads the settings and changes nothing.
  readOnly?: boolean;
  // Called after a save, so the page can load the app again.
  onSaved?: () => void;
};

function splitList(text: string): string[] {
  return text
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

export function AppForm({ app, readOnly = false, onSaved }: AppFormProps) {
  const { sessionClient, ended } = useAuthState();
  const navigate = useNavigate();
  const { notice, say, noticeId, noticeRef } = useNotice();
  const creating = app === undefined;

  const [types, setTypes] = useState<CommunityType[]>([]);
  const [key, setKey] = useState("");
  const [name, setName] = useState(app?.name ?? "");
  const [aliases, setAliases] = useState((app?.aliases ?? []).join(", "));
  const [chosenTypes, setChosenTypes] = useState<string[]>(app?.communityTypes ?? []);
  const [vertical, setVertical] = useState(app?.vertical ?? "faith-church");
  const [ios, setIos] = useState(app?.bundleIds.ios ?? "");
  const [android, setAndroid] = useState(app?.bundleIds.android ?? "");
  const [push, setPush] = useState(app?.pushAppId ?? "");
  const [minVersion, setMinVersion] = useState(app?.minSupportedVersion ?? "1.0.0");
  const [ticket, setTicket] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [isPending, setIsPending] = useState(false);
  const refs = useRef<Partial<Record<keyof Errors, HTMLElement | null>>>({});

  useEffect(() => {
    let current = true;
    if (!sessionClient) return;
    void sessionClient.authedPost(TYPES_PATH, {}).then((res) => {
      if (
        current &&
        res.kind === "response" &&
        res.status === 200 &&
        isCommunityTypeList(res.body)
      ) {
        setTypes(res.body);
      }
    });
    return () => {
      current = false;
    };
  }, [sessionClient]);

  // Focus goes to the first field with a message.
  useEffect(() => {
    const order: Array<keyof Errors> = [
      "key",
      "name",
      "aliases",
      "types",
      "vertical",
      "ios",
      "android",
      "minVersion",
      "ticket",
    ];
    const first = order.find((field) => errors[field] !== undefined);
    if (first) refs.current[first]?.focus();
  }, [errors]);

  const track = (field: keyof Errors) => (element: HTMLElement | null) => {
    refs.current[field] = element;
  };

  const toggleType = (typeKey: string, on: boolean) =>
    setChosenTypes((now) => (on ? [...now, typeKey] : now.filter((item) => item !== typeKey)));

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (isPending || !sessionClient || readOnly) return;
    const found: Errors = {};
    const nextAliases = splitList(aliases);
    if (creating && !APP_KEY_PATTERN.test(key.trim())) found.key = APP_KEY_INVALID_MESSAGE;
    if (name.trim() === "" || [...name.trim()].length > 60) found.name = APP_NAME_INVALID_MESSAGE;
    if (nextAliases.some((alias) => !APP_KEY_PATTERN.test(alias))) {
      found.aliases = APP_ALIASES_INVALID_MESSAGE;
    }
    if (chosenTypes.length === 0) found.types = APP_TYPES_INVALID_MESSAGE;
    if (!VERTICAL_PATTERN.test(vertical.trim())) found.vertical = APP_VERTICAL_INVALID_MESSAGE;
    if (ios.trim() !== "" && !BUNDLE_PATTERN.test(ios.trim()))
      found.ios = APP_BUNDLE_INVALID_MESSAGE;
    if (android.trim() !== "" && !BUNDLE_PATTERN.test(android.trim())) {
      found.android = APP_BUNDLE_INVALID_MESSAGE;
    }
    if (!APP_VERSION_PATTERN.test(minVersion.trim())) {
      found.minVersion = APP_MIN_VERSION_INVALID_MESSAGE;
    }
    if (!TICKET_PATTERN.test(ticket.trim())) found.ticket = TICKET_INVALID_MESSAGE;
    setErrors(found);
    if (Object.keys(found).length > 0) return;

    const fields = {
      ticketReference: ticket.trim(),
      name: name.trim(),
      aliases: nextAliases,
      region: "au",
      communityTypes: chosenTypes,
      vertical: vertical.trim(),
      bundleIds: {
        ...(ios.trim() === "" ? {} : { ios: ios.trim() }),
        ...(android.trim() === "" ? {} : { android: android.trim() }),
      },
      pushAppId: push.trim() === "" ? null : push.trim(),
      minSupportedVersion: minVersion.trim(),
    };

    setIsPending(true);
    try {
      const res = creating
        ? await sessionClient.authedPost(CREATE_PATH, { ...fields, key: key.trim() })
        : await sessionClient.authedPost(UPDATE_PATH, {
            ...fields,
            appId: app.id,
            version: app.version,
          });
      if (res.kind === "ended") {
        ended();
        void navigate("/sign-in");
        return;
      }
      if (res.kind !== "response") {
        say(LOST_ANSWER_MESSAGE, "error");
        return;
      }
      if (res.status === 200 || res.status === 201) {
        setTicket("");
        if (creating) {
          const id = (res.body as { id?: unknown } | undefined)?.id;
          say(APP_CREATED_MESSAGE, "success");
          if (typeof id === "string") void navigate(`/apps/${id}`);
        } else {
          say(APP_SAVED_MESSAGE, "success");
          onSaved?.();
        }
        return;
      }
      const code = errorCode(res.body);
      const field = (res.body as { field?: unknown } | undefined)?.field;
      if (res.status === 409 && code === "alias_taken") {
        setErrors(
          field === "key" ? { key: APP_KEY_TAKEN_MESSAGE } : { aliases: APP_ALIAS_TAKEN_MESSAGE },
        );
      } else if (res.status === 409 && code === "version_conflict") {
        say(APP_VERSION_CONFLICT_MESSAGE, "error");
      } else if (res.status === 400 && code === "unknown_community_type") {
        setErrors({ types: APP_TYPE_UNKNOWN_MESSAGE });
      } else if (res.status === 400) {
        say(BAD_REQUEST_MESSAGE, "error");
      } else if (res.status === 403) {
        say(FORBIDDEN_MESSAGE, "error");
      } else if (res.status === 503) {
        say(UNAVAILABLE_MESSAGE, "error");
      } else {
        say(GENERIC_ERROR_MESSAGE, "error");
      }
    } finally {
      setIsPending(false);
    }
  };

  const locked = readOnly || isPending;
  // A type the app already lists but the list does not show (for example while it loads).
  const typeKeys = [...new Set([...types.map((t) => t.key), ...(app?.communityTypes ?? [])])];
  const labelOf = (typeKey: string) => types.find((t) => t.key === typeKey)?.label ?? typeKey;

  return (
    <Panel
      title={creating ? APP_NEW_HEADING : APP_SETTINGS_HEADING}
      {...(creating
        ? { description: APP_NEW_DESCRIPTION }
        : readOnly
          ? { description: APP_SETTINGS_READ_ONLY_DESCRIPTION }
          : {})}
    >
      <form noValidate onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-3">
        <NoticeAlert notice={notice} noticeId={noticeId} noticeRef={noticeRef} />
        {creating ? (
          <Field label={APP_KEY_LABEL} help={APP_KEY_HINT} {...errorProp(errors.key)}>
            <Input
              ref={track("key")}
              type="text"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={key}
              disabled={locked}
              onChange={(e) => setKey(e.target.value)}
            />
          </Field>
        ) : (
          <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted-foreground">{APP_KEY_LABEL}</dt>
            <dd className="m-0 font-mono">{app.key}</dd>
          </dl>
        )}
        <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">{APP_MODE_LABEL}</dt>
          <dd className="m-0">{APP_MODE_DIRECTORY}</dd>
          <dt className="text-muted-foreground">{APP_REGION_LABEL}</dt>
          <dd className="m-0">{APP_REGION_VALUE}</dd>
        </dl>
        <Field label={APP_NAME_LABEL} {...errorProp(errors.name)}>
          <Input
            ref={track("name")}
            type="text"
            autoComplete="off"
            value={name}
            disabled={locked}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label={APP_ALIASES_LABEL} help={APP_ALIASES_HINT} {...errorProp(errors.aliases)}>
          <Input
            ref={track("aliases")}
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={aliases}
            disabled={locked}
            onChange={(e) => setAliases(e.target.value)}
          />
        </Field>
        <fieldset
          className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0"
          aria-describedby={errors.types ? "app-types-error" : undefined}
        >
          <legend className="mb-1 p-0 text-sm font-medium">{APP_TYPES_LEGEND}</legend>
          {typeKeys.map((typeKey, index) => (
            <Checkbox
              key={typeKey}
              ref={index === 0 ? track("types") : undefined}
              label={labelOf(typeKey)}
              checked={chosenTypes.includes(typeKey)}
              disabled={locked}
              onChange={(e) => toggleType(typeKey, e.target.checked)}
            />
          ))}
          {errors.types && (
            <p id="app-types-error" role="alert" className="m-0 text-sm text-destructive-ink">
              {errors.types}
            </p>
          )}
        </fieldset>
        <Field label={APP_VERTICAL_LABEL} {...errorProp(errors.vertical)}>
          <Input
            ref={track("vertical")}
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={vertical}
            disabled={locked}
            onChange={(e) => setVertical(e.target.value)}
          />
        </Field>
        <Field label={APP_IOS_LABEL} {...errorProp(errors.ios)}>
          <Input
            ref={track("ios")}
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={ios}
            disabled={locked}
            onChange={(e) => setIos(e.target.value)}
          />
        </Field>
        <Field label={APP_ANDROID_LABEL} {...errorProp(errors.android)}>
          <Input
            ref={track("android")}
            type="text"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={android}
            disabled={locked}
            onChange={(e) => setAndroid(e.target.value)}
          />
        </Field>
        <Field label={APP_PUSH_LABEL} help={APP_PUSH_HINT}>
          <Input
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={push}
            disabled={locked}
            onChange={(e) => setPush(e.target.value)}
          />
        </Field>
        <Field
          label={APP_MIN_VERSION_LABEL}
          help={APP_MIN_VERSION_HINT}
          {...errorProp(errors.minVersion)}
        >
          <Input
            ref={track("minVersion")}
            type="text"
            autoComplete="off"
            spellCheck={false}
            value={minVersion}
            disabled={locked}
            onChange={(e) => setMinVersion(e.target.value)}
          />
        </Field>
        {!readOnly && (
          <>
            <Field label={TICKET_LABEL} help={TICKET_HINT} {...errorProp(errors.ticket)}>
              <Input
                ref={track("ticket")}
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={ticket}
                disabled={locked}
                onChange={(e) => setTicket(e.target.value)}
              />
            </Field>
            <div>
              <Button type="submit" disabled={isPending}>
                {creating ? APP_CREATE_LABEL : APP_SAVE_LABEL}
              </Button>
            </div>
          </>
        )}
      </form>
    </Panel>
  );
}
