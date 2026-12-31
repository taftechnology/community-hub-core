import {
  opsWebsite,
  opsWebsitesAvailableResponse,
  opsWebsitesListResponse,
  type OpsWebsite,
  type OpsWebsitesAvailableResponse,
} from "@community-hub/contracts/website";
import { Alert, Button, ConfirmDialog, Field, Select, StatusBadge } from "@community-hub/ui";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { formatDate } from "./dates.js";
import {
  BAD_REQUEST_MESSAGE,
  DIALOG_CANCEL_LABEL,
  FORBIDDEN_MESSAGE,
  LOADING_MESSAGE,
  SAVE_NOT_FOUND_MESSAGE,
  TRY_AGAIN_BUTTON_LABEL,
  WEBSITE_ASSIGN_LABEL,
  WEBSITE_ASSIGN_SUBMIT_LABEL,
  WEBSITE_ASSIGNED_MESSAGE,
  WEBSITE_CHOOSE_LABEL,
  WEBSITE_CHOOSE_MISSING_MESSAGE,
  WEBSITE_CHOOSE_OPTION,
  WEBSITE_ERROR_MESSAGES,
  WEBSITE_FOUND_MESSAGE,
  WEBSITE_HEADING,
  WEBSITE_LOAD_ERROR_MESSAGE,
  WEBSITE_LOST_MESSAGE,
  WEBSITE_NONE_AVAILABLE_MESSAGE,
  WEBSITE_NONE_MESSAGE,
  WEBSITE_NOT_PUBLISHED_LABEL,
  WEBSITE_NOT_SET_UP_MESSAGE,
  WEBSITE_PUBLIC_LABEL,
  WEBSITE_REMOVE_CONFIRM_LABEL,
  WEBSITE_REMOVE_LABEL,
  WEBSITE_REMOVED_MESSAGE,
  WEBSITE_SUSPENDED_LABEL,
  websiteAssignDescription,
  websiteAssignTitle,
  websiteOptionLabel,
  websiteRemoveDescription,
  websiteRemoveTitle,
} from "./messages.js";
import { errorProp, type useNotice } from "./notice.js";
import { errorCode } from "./operator-form.js";
import type { SessionClient } from "./session.js";

const LIST_PATH = "/v1/ops/websites/list";
const AVAILABLE_PATH = "/v1/ops/websites/available";
const ASSIGN_PATH = "/v1/ops/websites/assign";
const UNASSIGN_PATH = "/v1/ops/websites/unassign";

type Websites =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "not_set_up" }
  | { status: "loaded"; byCommunity: ReadonlyMap<string, OpsWebsite> };

export type WebsitesOfOrganisation = {
  state: Websites;
  load: () => Promise<void>;
  set: (communityId: string, website: OpsWebsite | null) => void;
};

/** The websites of an organisation's communities, read once for the whole page. */
export function useWebsites(
  organisationId: string,
  sessionClient: SessionClient,
  endSession: () => void,
): WebsitesOfOrganisation {
  const [state, setState] = useState<Websites>({ status: "loading" });

  const load = useCallback(async () => {
    const res = await sessionClient.authedPost(LIST_PATH, { organisationId });
    if (res.kind === "ended") {
      endSession();
      return;
    }
    const parsed =
      res.kind === "response" && res.status === 200
        ? opsWebsitesListResponse.safeParse(res.body)
        : undefined;
    if (parsed?.success !== true) {
      setState({ status: "failed" });
    } else if (!parsed.data.setUp) {
      setState({ status: "not_set_up" });
    } else {
      const { websites } = parsed.data;
      setState({
        status: "loaded",
        byCommunity: new Map(websites.map((entry) => [entry.communityId, entry.website])),
      });
    }
  }, [sessionClient, organisationId, endSession]);

  useEffect(() => {
    void load();
  }, [load]);

  const set = useCallback((communityId: string, website: OpsWebsite | null) => {
    setState((current) => {
      if (current.status !== "loaded") {
        return current;
      }
      const byCommunity = new Map(current.byCommunity);
      if (website === null) {
        byCommunity.delete(communityId);
      } else {
        byCommunity.set(communityId, website);
      }
      return { status: "loaded", byCommunity };
    });
  }, []);

  return { state, load, set };
}

export type CommunityWebsiteProps = {
  organisationId: string;
  communityId: string;
  /** The community's name. */
  label: string;
  websites: WebsitesOfOrganisation;
  canEdit: boolean;
  sessionClient: SessionClient;
  say: ReturnType<typeof useNotice>["say"];
  endSession: () => void;
};

/** A community's website on its card: which one it has, and giving or taking one. */
export function CommunityWebsite(props: CommunityWebsiteProps) {
  const { websites, communityId, canEdit } = props;
  const { state } = websites;
  const website = state.status === "loaded" ? state.byCommunity.get(communityId) : undefined;
  return (
    <div className="flex flex-col gap-2">
      <h4 className="m-0 text-sm font-semibold text-foreground">{WEBSITE_HEADING}</h4>
      {state.status === "loading" && <Line>{LOADING_MESSAGE}</Line>}
      {state.status === "not_set_up" && <Line>{WEBSITE_NOT_SET_UP_MESSAGE}</Line>}
      {state.status === "failed" && (
        <div className="flex flex-col items-start gap-3">
          <Alert variant="destructive">{WEBSITE_LOAD_ERROR_MESSAGE}</Alert>
          <Button type="button" variant="outline" onClick={() => void websites.load()}>
            {TRY_AGAIN_BUTTON_LABEL}
          </Button>
        </div>
      )}
      {state.status === "loaded" &&
        (website === undefined ? (
          <>
            <Line>{WEBSITE_NONE_MESSAGE}</Line>
            {canEdit && <AssignWebsite {...props} />}
          </>
        ) : (
          <>
            <CurrentWebsite website={website} />
            {canEdit && <RemoveWebsite key={website.siteId} {...props} website={website} />}
          </>
        ))}
    </div>
  );
}

function Line({ children }: { children: string }) {
  return <p className="m-0 max-w-3xl text-sm text-muted-foreground">{children}</p>;
}

function CurrentWebsite({ website }: { website: OpsWebsite }) {
  const { address, state, publishedAt } = website;
  const isPublic = state === "ready" && publishedAt !== null;
  return (
    <div className="flex flex-wrap items-center gap-3 text-sm">
      {isPublic && address.startsWith("https://") ? (
        <a
          href={address}
          target="_blank"
          rel="noopener noreferrer"
          className="break-all text-primary-ink underline"
        >
          {address}
        </a>
      ) : (
        <span className="break-all">{address}</span>
      )}
      {state === "suspended" ? (
        <StatusBadge tone="danger">{WEBSITE_SUSPENDED_LABEL}</StatusBadge>
      ) : isPublic ? (
        <StatusBadge tone="success">{WEBSITE_PUBLIC_LABEL}</StatusBadge>
      ) : (
        <StatusBadge tone="neutral">{WEBSITE_NOT_PUBLISHED_LABEL}</StatusBadge>
      )}
    </div>
  );
}

type Outcome = { kind: "ok"; body: unknown } | { kind: "ended" } | { kind: "error"; text: string };

/** One call, and the words for an answer that isn't a success. */
async function post(sessionClient: SessionClient, path: string, body: object): Promise<Outcome> {
  const res = await sessionClient.authedPost(path, body);
  if (res.kind === "ended") {
    return { kind: "ended" };
  }
  if (res.kind !== "response") {
    return { kind: "error", text: WEBSITE_LOST_MESSAGE };
  }
  if (res.status === 200 || res.status === 204) {
    return { kind: "ok", body: res.body };
  }
  const code = errorCode(res.body);
  const text =
    code !== undefined && Object.hasOwn(WEBSITE_ERROR_MESSAGES, code)
      ? WEBSITE_ERROR_MESSAGES[code]!
      : res.status === 403
        ? FORBIDDEN_MESSAGE
        : res.status === 404
          ? SAVE_NOT_FOUND_MESSAGE
          : res.status === 400
            ? BAD_REQUEST_MESSAGE
            : WEBSITE_LOST_MESSAGE;
  return { kind: "error", text };
}

type Site = OpsWebsitesAvailableResponse["sites"][number];

function AssignWebsite(props: CommunityWebsiteProps) {
  const { organisationId, communityId, label, websites, sessionClient, say, endSession } = props;
  const [sites, setSites] = useState<readonly Site[] | undefined>(undefined);
  const [siteId, setSiteId] = useState("");
  const [error, setError] = useState<string | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const running = useRef(false);
  const selectRef = useRef<HTMLSelectElement>(null);
  const chosen = sites?.find((site) => site.siteId === siteId);

  // The list opens on the picker, so a keyboard user carries on from there.
  useEffect(() => {
    if (sites !== undefined) {
      selectRef.current?.focus();
    }
  }, [sites]);

  const close = () => {
    setSites(undefined);
    setSiteId("");
    setError(undefined);
    setConfirming(false);
  };

  const once = async (work: () => Promise<void>) => {
    if (running.current) {
      return;
    }
    running.current = true;
    setPending(true);
    try {
      await work();
    } finally {
      running.current = false;
      setPending(false);
    }
  };

  const open = () =>
    once(async () => {
      const outcome = await post(sessionClient, AVAILABLE_PATH, { organisationId, communityId });
      if (outcome.kind === "ended") {
        endSession();
        return;
      }
      const parsed =
        outcome.kind === "ok" ? opsWebsitesAvailableResponse.safeParse(outcome.body) : undefined;
      if (parsed?.success !== true) {
        say(outcome.kind === "error" ? outcome.text : WEBSITE_LOAD_ERROR_MESSAGE, "error");
      } else if (parsed.data.website !== null) {
        websites.set(communityId, parsed.data.website);
        say(WEBSITE_FOUND_MESSAGE, "success");
      } else {
        setSites(parsed.data.sites);
      }
    });

  const assign = () =>
    once(async () => {
      const outcome = await post(sessionClient, ASSIGN_PATH, {
        organisationId,
        communityId,
        siteId,
      });
      close();
      if (outcome.kind === "ended") {
        endSession();
        return;
      }
      const parsed = outcome.kind === "ok" ? opsWebsite.safeParse(outcome.body) : undefined;
      if (parsed?.success === true) {
        websites.set(communityId, parsed.data);
        say(WEBSITE_ASSIGNED_MESSAGE, "success");
        return;
      }
      say(outcome.kind === "error" ? outcome.text : WEBSITE_LOST_MESSAGE, "error");
      await websites.load();
    });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (chosen === undefined) {
      setError(WEBSITE_CHOOSE_MISSING_MESSAGE);
      selectRef.current?.focus();
      return;
    }
    setError(undefined);
    setConfirming(true);
  };

  if (sites === undefined) {
    return (
      <div>
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          aria-label={`${WEBSITE_ASSIGN_LABEL} to ${label}`}
          onClick={() => void open()}
        >
          {pending ? LOADING_MESSAGE : WEBSITE_ASSIGN_LABEL}
        </Button>
      </div>
    );
  }
  if (sites.length === 0) {
    return (
      <div className="flex flex-col items-start gap-3">
        <p role="status" className="m-0 max-w-3xl text-sm text-foreground">
          {WEBSITE_NONE_AVAILABLE_MESSAGE}
        </p>
        <Button type="button" variant="outline" onClick={close}>
          {DIALOG_CANCEL_LABEL}
        </Button>
      </div>
    );
  }
  return (
    <form
      noValidate
      aria-label={`${WEBSITE_ASSIGN_LABEL} to ${label}`}
      onSubmit={submit}
      className="flex flex-col gap-3"
    >
      <Field label={WEBSITE_CHOOSE_LABEL} {...errorProp(error)}>
        <Select
          ref={selectRef}
          value={siteId}
          disabled={pending}
          onChange={(event) => {
            setSiteId(event.target.value);
          }}
        >
          <option value="">{WEBSITE_CHOOSE_OPTION}</option>
          {sites.map((site) => (
            <option key={site.siteId} value={site.siteId}>
              {websiteOptionLabel(site.name, formatDate(site.createdAt), site.published)}
            </option>
          ))}
        </Select>
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={pending}>
          {WEBSITE_ASSIGN_SUBMIT_LABEL}
        </Button>
        <Button type="button" variant="outline" disabled={pending} onClick={close}>
          {DIALOG_CANCEL_LABEL}
        </Button>
      </div>
      {chosen !== undefined && (
        <ConfirmDialog
          open={confirming}
          onOpenChange={(next) => {
            if (!next && !pending) setConfirming(false);
          }}
          title={websiteAssignTitle(chosen.name, label)}
          description={websiteAssignDescription(label, chosen.published)}
          confirmLabel={WEBSITE_ASSIGN_SUBMIT_LABEL}
          cancelLabel={DIALOG_CANCEL_LABEL}
          pending={pending}
          onConfirm={() => void assign()}
        />
      )}
    </form>
  );
}

function RemoveWebsite(props: CommunityWebsiteProps & { website: OpsWebsite }) {
  const { organisationId, communityId, label, websites, website } = props;
  const { sessionClient, say, endSession } = props;
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const running = useRef(false);

  const remove = async () => {
    if (running.current) {
      return;
    }
    running.current = true;
    setPending(true);
    try {
      const outcome = await post(sessionClient, UNASSIGN_PATH, {
        organisationId,
        communityId,
        siteId: website.siteId,
      });
      setConfirming(false);
      if (outcome.kind === "ended") {
        endSession();
      } else if (outcome.kind === "ok") {
        websites.set(communityId, null);
        say(WEBSITE_REMOVED_MESSAGE, "success");
      } else {
        say(outcome.text, "error");
        await websites.load();
      }
    } finally {
      running.current = false;
      setPending(false);
    }
  };

  return (
    <div>
      <Button
        type="button"
        variant="outline"
        aria-label={`${WEBSITE_REMOVE_LABEL} from ${label}`}
        onClick={() => setConfirming(true)}
      >
        {WEBSITE_REMOVE_LABEL}
      </Button>
      <ConfirmDialog
        open={confirming}
        onOpenChange={(next) => {
          if (!next && !pending) setConfirming(false);
        }}
        title={websiteRemoveTitle(label)}
        description={websiteRemoveDescription(label)}
        confirmLabel={WEBSITE_REMOVE_CONFIRM_LABEL}
        cancelLabel={DIALOG_CANCEL_LABEL}
        tone="danger"
        pending={pending}
        onConfirm={() => void remove()}
      />
    </div>
  );
}
