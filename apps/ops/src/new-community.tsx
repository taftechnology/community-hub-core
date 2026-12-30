import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { Alert, Button, Checkbox, Field, Input, RadioCards, Select } from "@community-hub/ui";
import type { OpsCommunityCreateBody } from "@community-hub/contracts/ops";

import { useAuthState } from "./auth-state.js";
import { isCommunityTypeList, suggestSlug, type CommunityType } from "./community-data.js";
import { isDirectoryResponse, type DirectoryOrganisation } from "./directory.js";
import type { OpsDeps } from "./deps.js";
import { useFocusHeading } from "./focus.js";
import { usePageTitle } from "./page-title.js";
import {
  BAD_REQUEST_MESSAGE,
  COMMUNITY_TYPES_LOAD_ERROR_MESSAGE,
  FORBIDDEN_MESSAGE,
  GENERIC_ERROR_MESSAGE,
  LOADING_MESSAGE,
  NEW_COMMUNITY_BILLING_FAILED_NOTE,
  newCommunityModeKeptNote,
  NEW_COMMUNITY_BILLING_MODE_LEGEND,
  NEW_COMMUNITY_CREATED_EXISTING_MESSAGE,
  NEW_COMMUNITY_CREATED_NEW_MESSAGE,
  NEW_COMMUNITY_EMAIL_HINT,
  NEW_COMMUNITY_EMAIL_INVALID_MESSAGE,
  NEW_COMMUNITY_EMAIL_LABEL,
  NEW_COMMUNITY_EXISTING_BILLING_HINT,
  NEW_COMMUNITY_HEADING,
  NEW_COMMUNITY_INCOMPLETE_MESSAGE,
  NEW_COMMUNITY_LOST_MESSAGE,
  NEW_COMMUNITY_NAME_INVALID_MESSAGE,
  NEW_COMMUNITY_NAME_LABEL,
  NEW_COMMUNITY_NAME_REQUIRED_MESSAGE,
  NEW_COMMUNITY_NEW_ORGANISATION_OPTION,
  NEW_COMMUNITY_NOT_FOUND_MESSAGE,
  NEW_COMMUNITY_ORG_NAME_LABEL,
  NEW_COMMUNITY_ORG_SLUG_LABEL,
  NEW_COMMUNITY_ORGANISATION_LABEL,
  NEW_COMMUNITY_ORGANISATIONS_ERROR_MESSAGE,
  NEW_COMMUNITY_OWNER_UNAVAILABLE_MESSAGE,
  NEW_COMMUNITY_PACK_LABEL,
  NEW_COMMUNITY_SETUP_LINK,
  NEW_COMMUNITY_SETUP_LINK_HINT,
  NEW_COMMUNITY_SEVERAL_LABEL,
  NEW_COMMUNITY_SLUG_INVALID_MESSAGE,
  NEW_COMMUNITY_SLUG_LABEL,
  NEW_COMMUNITY_SLUG_REQUIRED_MESSAGE,
  NEW_COMMUNITY_SLUG_TAKEN_MESSAGE,
  NEW_COMMUNITY_SUBMIT_LABEL,
  NEW_COMMUNITY_TYPE_LABEL,
  NEW_COMMUNITY_TYPE_REQUIRED_MESSAGE,
  NEW_COMMUNITY_TYPE_UNKNOWN_MESSAGE,
  NEW_COMMUNITY_VIEW_ORGANISATION_LINK,
  NO_COMMUNITY_TYPES_MESSAGE,
  ORG_BILLING_MODE_WORDS,
  PASSKEY_FAILED_MESSAGE,
  SLUG_WARNING,
  TICKET_HINT,
  TICKET_INVALID_MESSAGE,
  TICKET_LABEL,
  TRY_AGAIN_BUTTON_LABEL,
  UNAVAILABLE_MESSAGE,
} from "./messages.js";
import { errorProp, NoticeAlert, useNotice } from "./notice.js";
import { errorCode, looksLikeAddress, TICKET_PATTERN } from "./operator-form.js";
import { runPasskeyStep } from "./passkey-step.js";

const OPTIONS_PATH = "/v1/ops/communities/create/options";
const CREATE_PATH = "/v1/ops/communities/create";
const TYPES_PATH = "/v1/ops/community-types/list";

const NEW_ORGANISATION = "new";
const DEFAULT_TYPE = "church";

type FieldKey =
  "organisation" | "orgName" | "orgSlug" | "name" | "slug" | "type" | "email" | "ticket";

type Loaded<T> = { status: "loading" } | { status: "loaded"; value: T } | { status: "failed" };

type Done = { organisationId: string; owner: "marked" | "none" };
type BillingMode = NonNullable<OpsCommunityCreateBody["billingMode"]>;

function isCreateAnswer(value: unknown): value is { organisationId: string; owner: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { organisationId?: unknown }).organisationId === "string" &&
    typeof (value as { owner?: unknown }).owner === "string"
  );
}

export type NewCommunityProps = {
  deps: OpsDeps;
};

export function NewCommunity({ deps }: NewCommunityProps) {
  const { sessionClient, ended } = useAuthState();
  const navigate = useNavigate();
  usePageTitle(NEW_COMMUNITY_HEADING);
  useFocusHeading();
  const { notice, say, clear, noticeId, noticeRef } = useNotice();

  const [types, setTypes] = useState<Loaded<CommunityType[]>>({ status: "loading" });
  const [orgs, setOrgs] = useState<Loaded<DirectoryOrganisation[]>>({ status: "loading" });

  const [organisation, setOrganisation] = useState(NEW_ORGANISATION);
  const [orgName, setOrgName] = useState("");
  const [orgSlug, setOrgSlug] = useState("");
  const [orgSlugEdited, setOrgSlugEdited] = useState(false);
  const [several, setSeveral] = useState(false);
  const [billingMode, setBillingMode] = useState<BillingMode>("self_serve");
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [typeKey, setTypeKey] = useState("");
  const [email, setEmail] = useState("");
  const [ticket, setTicket] = useState("");

  const [fieldErrors, setFieldErrors] = useState<Partial<Record<FieldKey, string>>>({});
  // Fields the server's answer is about. They point at the message at the top.
  const [serverFields, setServerFields] = useState<FieldKey[]>([]);
  const [isPending, setIsPending] = useState(false);
  const [done, setDone] = useState<Done | undefined>(undefined);
  const running = useRef(false);
  const inputs = useRef<Partial<Record<FieldKey, HTMLElement | null>>>({});

  const isNew = organisation === NEW_ORGANISATION;

  const loadTypes = useCallback(async () => {
    if (!sessionClient) {
      setTypes({ status: "failed" });
      return;
    }
    setTypes({ status: "loading" });
    const res = await sessionClient.authedPost(TYPES_PATH, {});
    if (res.kind === "ended") {
      ended();
      void navigate("/sign-in");
      return;
    }
    if (res.kind === "response" && res.status === 200 && isCommunityTypeList(res.body)) {
      const list = res.body;
      setTypes({ status: "loaded", value: list });
      setTypeKey((current) => {
        if (current !== "" && list.some((t) => t.key === current)) {
          return current;
        }
        return list.find((t) => t.key === DEFAULT_TYPE)?.key ?? list[0]?.key ?? "";
      });
      return;
    }
    setTypes({ status: "failed" });
  }, [sessionClient, ended, navigate]);

  const loadOrganisations = useCallback(async () => {
    if (!sessionClient) {
      setOrgs({ status: "failed" });
      return;
    }
    const res = await sessionClient.authedGet("/v1/ops/directory");
    if (res.kind === "ended") {
      ended();
      void navigate("/sign-in");
      return;
    }
    if (res.kind === "response" && res.status === 200 && isDirectoryResponse(res.body)) {
      setOrgs({ status: "loaded", value: res.body.organisations });
      return;
    }
    setOrgs({ status: "failed" });
  }, [sessionClient, ended, navigate]);

  useEffect(() => {
    void loadTypes();
    void loadOrganisations();
  }, [loadTypes, loadOrganisations]);

  const typeList = types.status === "loaded" ? types.value : [];
  const selectedType = typeList.find((t) => t.key === typeKey);

  const describedBy = (field: FieldKey) => (serverFields.includes(field) ? noticeId : undefined);
  const invalid = (field: FieldKey) => (serverFields.includes(field) ? true : undefined);
  const track = (field: FieldKey) => (el: HTMLElement | null) => {
    inputs.current[field] = el;
  };

  const changeOrgName = (value: string) => {
    setOrgName(value);
    if (!orgSlugEdited) {
      setOrgSlug(suggestSlug(value));
    }
  };
  const changeName = (value: string) => {
    setName(value);
    if (!slugEdited) {
      setSlug(suggestSlug(value));
    }
  };

  const resetForm = () => {
    setOrganisation(NEW_ORGANISATION);
    setOrgName("");
    setOrgSlug("");
    setOrgSlugEdited(false);
    setSeveral(false);
    setBillingMode("self_serve");
    setName("");
    setSlug("");
    setSlugEdited(false);
    setEmail("");
    setTicket("");
    setFieldErrors({});
    setServerFields([]);
  };

  const validate = (): Partial<Record<FieldKey, string>> => {
    const errors: Partial<Record<FieldKey, string>> = {};
    if (isNew) {
      if (orgName.trim() === "") errors.orgName = NEW_COMMUNITY_NAME_REQUIRED_MESSAGE;
      if (orgSlug.trim() === "") errors.orgSlug = NEW_COMMUNITY_SLUG_REQUIRED_MESSAGE;
    }
    if (name.trim() === "") errors.name = NEW_COMMUNITY_NAME_REQUIRED_MESSAGE;
    if (slug.trim() === "") errors.slug = NEW_COMMUNITY_SLUG_REQUIRED_MESSAGE;
    if (selectedType === undefined) errors.type = NEW_COMMUNITY_TYPE_REQUIRED_MESSAGE;
    if (isNew && !looksLikeAddress(email.trim()))
      errors.email = NEW_COMMUNITY_EMAIL_INVALID_MESSAGE;
    if (!TICKET_PATTERN.test(ticket.trim())) errors.ticket = TICKET_INVALID_MESSAGE;
    return errors;
  };

  const endSession = () => {
    setEmail("");
    ended();
    void navigate("/sign-in");
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (running.current || !sessionClient) {
      return;
    }
    clear();
    setServerFields([]);
    const errors = validate();
    setFieldErrors(errors);
    const order: FieldKey[] = ["orgName", "orgSlug", "name", "slug", "type", "email", "ticket"];
    const first = order.find((key) => errors[key] !== undefined);
    if (first) {
      inputs.current[first]?.focus();
      return;
    }

    running.current = true;
    setIsPending(true);
    try {
      const step = await runPasskeyStep(sessionClient, deps, OPTIONS_PATH);
      if (step.kind === "ended") {
        endSession();
        return;
      }
      if (step.kind === "forbidden") {
        say(FORBIDDEN_MESSAGE, "error");
        return;
      }
      if (step.kind === "failed") {
        say(GENERIC_ERROR_MESSAGE, "error");
        return;
      }
      if (step.kind === "passkey") {
        say(PASSKEY_FAILED_MESSAGE, "error");
        return;
      }

      const body: OpsCommunityCreateBody = {
        organisation: isNew
          ? { new: { name: orgName.trim(), slug: orgSlug.trim(), several } }
          : { existingId: organisation },
        community: { name: name.trim(), slug: slug.trim(), typeKey },
        ...(isNew ? { ownerEmail: email.trim(), billingMode } : {}),
        ticketReference: ticket.trim(),
        assertion: step.assertion,
      };
      const res = await sessionClient.authedPost(CREATE_PATH, body);
      if (res.kind === "ended") {
        endSession();
        return;
      }
      if (res.kind !== "response") {
        // The create may have been applied. Sending the same form again is safe.
        say(NEW_COMMUNITY_LOST_MESSAGE, "error");
        return;
      }

      const code = errorCode(res.body);
      if (res.status === 200 && isCreateAnswer(res.body)) {
        // The address leaves the page with the success. No answer carries it, and none is shown.
        const result: Done = {
          organisationId: res.body.organisationId,
          owner: res.body.owner === "marked" ? "marked" : "none",
        };
        resetForm();
        setDone(result);
        const billingFailed = (res.body as { billing?: unknown }).billing === "failed";
        const stored = (res.body as { billingMode?: unknown }).billingMode;
        const keptNote =
          isNew && (stored === "self_serve" || stored === "invoiced") && stored !== billingMode
            ? newCommunityModeKeptNote(stored)
            : null;
        const detail = [
          ...(billingFailed ? [NEW_COMMUNITY_BILLING_FAILED_NOTE] : []),
          ...(keptNote === null ? [] : [keptNote]),
        ];
        say(
          result.owner === "marked"
            ? NEW_COMMUNITY_CREATED_NEW_MESSAGE
            : NEW_COMMUNITY_CREATED_EXISTING_MESSAGE,
          billingFailed ? "error" : "success",
          detail.length > 0 ? { detail } : undefined,
        );
        void loadOrganisations();
        return;
      }

      const slugFields: FieldKey[] = isNew ? ["orgSlug", "slug"] : ["slug"];
      switch (res.status) {
        case 409:
          if (code === "slug_taken") {
            setServerFields(slugFields);
            say(NEW_COMMUNITY_SLUG_TAKEN_MESSAGE, "error");
          } else if (code === "owner_unavailable") {
            setServerFields(["email"]);
            say(NEW_COMMUNITY_OWNER_UNAVAILABLE_MESSAGE, "error");
          } else {
            say(GENERIC_ERROR_MESSAGE, "error");
          }
          return;
        case 400:
          if (code === "slug_invalid") {
            setServerFields(slugFields);
            say(NEW_COMMUNITY_SLUG_INVALID_MESSAGE, "error");
          } else if (code === "name_invalid") {
            setServerFields(isNew ? ["orgName", "name"] : ["name"]);
            say(NEW_COMMUNITY_NAME_INVALID_MESSAGE, "error");
          } else if (code === "type_unknown") {
            setServerFields(["type"]);
            say(NEW_COMMUNITY_TYPE_UNKNOWN_MESSAGE, "error");
          } else {
            say(BAD_REQUEST_MESSAGE, "error");
          }
          return;
        case 404:
          setServerFields(["organisation"]);
          say(NEW_COMMUNITY_NOT_FOUND_MESSAGE, "error");
          return;
        case 403:
          say(code === "fresh_required" ? PASSKEY_FAILED_MESSAGE : FORBIDDEN_MESSAGE, "error");
          return;
        case 500:
          say(
            code === "incomplete" ? NEW_COMMUNITY_INCOMPLETE_MESSAGE : GENERIC_ERROR_MESSAGE,
            "error",
          );
          return;
        case 503:
          say(UNAVAILABLE_MESSAGE, "error");
          return;
        default:
          say(GENERIC_ERROR_MESSAGE, "error");
      }
    } catch {
      say(GENERIC_ERROR_MESSAGE, "error");
    } finally {
      running.current = false;
      setIsPending(false);
    }
  };

  if (done) {
    return (
      <div className="flex max-w-xl flex-col gap-4">
        <NoticeAlert notice={notice} noticeId={noticeId} noticeRef={noticeRef}>
          <ul className="m-0 mt-2 flex list-none flex-col gap-1 p-0">
            {done.owner === "marked" && (
              <li>
                <a href="#/second-factor-setup-code" className="underline">
                  {NEW_COMMUNITY_SETUP_LINK}
                </a>{" "}
                <span className="text-muted-foreground">{NEW_COMMUNITY_SETUP_LINK_HINT}</span>
              </li>
            )}
            <li>
              <a href={`#/organisations/${done.organisationId}`} className="underline">
                {NEW_COMMUNITY_VIEW_ORGANISATION_LINK}
              </a>
            </li>
          </ul>
        </NoticeAlert>
        <div>
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setDone(undefined);
              clear();
            }}
          >
            {NEW_COMMUNITY_HEADING}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex max-w-xl flex-col gap-4">
      <NoticeAlert notice={notice} noticeId={noticeId} noticeRef={noticeRef} />
      {types.status === "loading" && (
        <p role="status" className="text-sm text-muted-foreground">
          {LOADING_MESSAGE}
        </p>
      )}
      {types.status === "failed" && (
        <div className="flex flex-col gap-4">
          <Alert role="alert" variant="destructive">
            {COMMUNITY_TYPES_LOAD_ERROR_MESSAGE}
          </Alert>
          <div>
            <Button type="button" onClick={() => void loadTypes()}>
              {TRY_AGAIN_BUTTON_LABEL}
            </Button>
          </div>
        </div>
      )}
      {types.status === "loaded" && typeList.length === 0 && (
        <p className="text-sm text-muted-foreground">{NO_COMMUNITY_TYPES_MESSAGE}</p>
      )}
      {types.status === "loaded" && typeList.length > 0 && (
        <form noValidate onSubmit={(e) => void handleSubmit(e)} className="flex flex-col gap-4">
          {orgs.status === "failed" && (
            <p className="text-sm text-muted-foreground">
              {NEW_COMMUNITY_ORGANISATIONS_ERROR_MESSAGE}
            </p>
          )}
          <Field
            label={NEW_COMMUNITY_ORGANISATION_LABEL}
            {...(isNew ? {} : { help: NEW_COMMUNITY_EXISTING_BILLING_HINT })}
          >
            <Select
              ref={track("organisation")}
              value={organisation}
              disabled={isPending}
              aria-invalid={invalid("organisation")}
              aria-describedby={describedBy("organisation")}
              onChange={(e) => setOrganisation(e.target.value)}
            >
              <option value={NEW_ORGANISATION}>{NEW_COMMUNITY_NEW_ORGANISATION_OPTION}</option>
              {orgs.status === "loaded" &&
                orgs.value.map((org) => (
                  <option key={org.id} value={org.id}>
                    {org.name !== null ? `${org.name} (${org.slug})` : org.slug}
                  </option>
                ))}
            </Select>
          </Field>

          {isNew && (
            <>
              <Field label={NEW_COMMUNITY_ORG_NAME_LABEL} {...errorProp(fieldErrors.orgName)}>
                <Input
                  ref={track("orgName")}
                  type="text"
                  autoComplete="off"
                  value={orgName}
                  disabled={isPending}
                  aria-invalid={invalid("orgName")}
                  aria-describedby={describedBy("orgName")}
                  onChange={(e) => changeOrgName(e.target.value)}
                />
              </Field>
              <Field
                label={NEW_COMMUNITY_ORG_SLUG_LABEL}
                help={SLUG_WARNING}
                {...errorProp(fieldErrors.orgSlug)}
              >
                <Input
                  ref={track("orgSlug")}
                  type="text"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={orgSlug}
                  disabled={isPending}
                  aria-invalid={invalid("orgSlug")}
                  aria-describedby={describedBy("orgSlug")}
                  onChange={(e) => {
                    setOrgSlug(e.target.value);
                    setOrgSlugEdited(true);
                  }}
                />
              </Field>
              <Checkbox
                label={NEW_COMMUNITY_SEVERAL_LABEL}
                checked={several}
                disabled={isPending}
                onChange={(e) => setSeveral(e.target.checked)}
              />
              <RadioCards
                legend={NEW_COMMUNITY_BILLING_MODE_LEGEND}
                name="billingMode"
                value={billingMode}
                disabled={isPending}
                onChange={(value) => setBillingMode(value as BillingMode)}
                options={(["self_serve", "invoiced"] as const).map((value) => ({
                  value,
                  label: ORG_BILLING_MODE_WORDS[value]!,
                }))}
              />
            </>
          )}

          <Field label={NEW_COMMUNITY_NAME_LABEL} {...errorProp(fieldErrors.name)}>
            <Input
              ref={track("name")}
              type="text"
              autoComplete="off"
              value={name}
              disabled={isPending}
              aria-invalid={invalid("name")}
              aria-describedby={describedBy("name")}
              onChange={(e) => changeName(e.target.value)}
            />
          </Field>
          <Field
            label={NEW_COMMUNITY_SLUG_LABEL}
            help={SLUG_WARNING}
            {...errorProp(fieldErrors.slug)}
          >
            <Input
              ref={track("slug")}
              type="text"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={slug}
              disabled={isPending}
              aria-invalid={invalid("slug")}
              aria-describedby={describedBy("slug")}
              onChange={(e) => {
                setSlug(e.target.value);
                setSlugEdited(true);
              }}
            />
          </Field>
          <Field label={NEW_COMMUNITY_TYPE_LABEL} {...errorProp(fieldErrors.type)}>
            <Select
              ref={track("type")}
              value={typeKey}
              disabled={isPending}
              aria-invalid={invalid("type")}
              aria-describedby={describedBy("type")}
              onChange={(e) => setTypeKey(e.target.value)}
            >
              {typeList.map((type) => (
                <option key={type.key} value={type.key}>
                  {type.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={NEW_COMMUNITY_PACK_LABEL}>
            <Input type="text" readOnly value={selectedType?.defaultVerticalPack ?? ""} />
          </Field>

          {isNew && (
            <Field
              label={NEW_COMMUNITY_EMAIL_LABEL}
              help={NEW_COMMUNITY_EMAIL_HINT}
              {...errorProp(fieldErrors.email)}
            >
              <Input
                ref={track("email")}
                type="email"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={email}
                disabled={isPending}
                aria-invalid={invalid("email")}
                aria-describedby={describedBy("email")}
                onChange={(e) => setEmail(e.target.value)}
              />
            </Field>
          )}

          <Field label={TICKET_LABEL} help={TICKET_HINT} {...errorProp(fieldErrors.ticket)}>
            <Input
              ref={track("ticket")}
              type="text"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={ticket}
              disabled={isPending}
              onChange={(e) => setTicket(e.target.value)}
            />
          </Field>

          <div>
            <Button type="submit" disabled={isPending} aria-busy={isPending ? true : undefined}>
              {NEW_COMMUNITY_SUBMIT_LABEL}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
