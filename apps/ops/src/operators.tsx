import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { Check, CircleCheck, Clock, Copy, Search, UserPlus } from "lucide-react";
import {
  OPERATOR_ROLE_KEYS,
  opsOperatorGrantResponse,
  opsOperatorRecoverResponse,
  opsOperatorsListResponse,
  type OpsOperatorsListResponse,
} from "@community-hub/contracts/ops";
import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  DataTable,
  Field,
  Input,
  Panel,
  Select,
  StatusBadge,
  type DataTableColumn,
  type StatusBadgeTone,
} from "@community-hub/ui";

import { OPERATOR_PATHS } from "./api.js";
import { useAuthState } from "./auth-state.js";
import { formatDate, formatDateTime } from "./dates.js";
import type { OpsDeps } from "./deps.js";
import { useFocusHeading } from "./focus.js";
import { focusPageTitle, usePageTitle } from "./page-title.js";
import { errorCode, looksLikeAddress, TICKET_PATTERN } from "./operator-form.js";
import {
  GENERIC_ERROR_MESSAGE,
  OPERATORS_ACTION_CANCEL_LABEL,
  OPERATORS_ALREADY_ENROLLED_MESSAGE,
  OPERATORS_LINK_BUTTON_LABEL,
  OPERATORS_LINK_DIALOG_CONFIRM_LABEL,
  OPERATORS_LINK_DIALOG_DESCRIPTION,
  OPERATORS_LINK_DIALOG_TITLE,
  OPERATORS_LINK_FAILED_MESSAGE,
  OPERATORS_LINK_HEADING,
  OPERATORS_LINK_SENT_MESSAGE,
  OPERATORS_LINK_SUBMIT_LABEL,
  OPERATORS_CHANGE_ROLES_BUTTON_LABEL,
  OPERATORS_CHANGE_ROLES_DIALOG_CONFIRM_LABEL,
  OPERATORS_CHANGE_ROLES_DIALOG_TITLE,
  OPERATORS_CHANGE_ROLES_DONE_MESSAGE,
  OPERATORS_CHANGE_ROLES_EMPTY_MESSAGE,
  OPERATORS_CHANGE_ROLES_HEADING,
  OPERATORS_CHANGE_ROLES_SUBMIT_LABEL,
  OPERATORS_CHANGE_ROLES_UNCHANGED_MESSAGE,
  OPERATORS_FILTER_ALL,
  OPERATORS_FILTER_LABEL,
  OPERATORS_FILTER_NONE_MESSAGE,
  OPERATORS_FORBIDDEN_ROLE_MESSAGE,
  OPERATORS_NOT_ACTIVE_MESSAGE,
  OPERATORS_REGRANT_BUTTON_LABEL,
  OPERATORS_REGRANT_HINT,
  OPERATORS_REVOKED_ON,
  OPERATORS_STATUS_REVOKED,
  OPERATORS_ADDRESS_INVALID_MESSAGE,
  OPERATORS_ALREADY_OPERATOR_MESSAGE,
  OPERATORS_BAD_REQUEST_MESSAGE,
  OPERATORS_CODE_COPIED_MESSAGE,
  OPERATORS_CODE_COPY_LABEL,
  OPERATORS_CODE_HEADING,
  OPERATORS_CODE_HIDE_LABEL,
  OPERATORS_CODE_INSTRUCTION,
  OPERATORS_COLUMN_ACTIONS,
  OPERATORS_COLUMN_GRANTED,
  OPERATORS_COLUMN_LAST_SIGNED_IN,
  OPERATORS_COLUMN_OPERATOR,
  OPERATORS_COLUMN_PASSKEYS,
  OPERATORS_COLUMN_ROLES,
  OPERATORS_COPIED_MESSAGE,
  OPERATORS_COPY_LABEL,
  OPERATORS_DIALOG_CANCEL_LABEL,
  OPERATORS_ENROLMENT_OPEN_MESSAGE,
  OPERATORS_FAILED_MESSAGE,
  OPERATORS_FIND_BUTTON_LABEL,
  OPERATORS_FIND_DESCRIPTION,
  OPERATORS_FIND_FOUND_MESSAGE,
  OPERATORS_FIND_HEADING,
  OPERATORS_FIND_LABEL,
  OPERATORS_FIND_NONE_MESSAGE,
  OPERATORS_FORBIDDEN_MESSAGE,
  OPERATORS_GRANT_BUTTON_LABEL,
  OPERATORS_GRANT_DESCRIPTION,
  OPERATORS_GRANT_DIALOG_CONFIRM_LABEL,
  OPERATORS_GRANT_DIALOG_TITLE,
  OPERATORS_GRANT_EMAIL_LABEL,
  OPERATORS_GRANT_HEADING,
  OPERATORS_HEADING,
  OPERATORS_INTRO_MESSAGE,
  OPERATORS_LAST_HOLDER_MESSAGE,
  OPERATORS_LOADING_MESSAGE,
  OPERATORS_LOST_MESSAGE,
  OPERATORS_MATCH_LABEL,
  OPERATORS_NEVER_SIGNED_IN,
  OPERATORS_NOT_FOUND_MESSAGE,
  OPERATORS_PASSKEY_CANCELLED_MESSAGE,
  OPERATORS_RECOVER_BUTTON_LABEL,
  OPERATORS_RECOVER_DIALOG_CONFIRM_LABEL,
  OPERATORS_RECOVER_DIALOG_TITLE,
  OPERATORS_RECOVER_HEADING,
  OPERATORS_RECOVER_SUBMIT_LABEL,
  OPERATORS_REVOKE_BUTTON_LABEL,
  OPERATORS_REVOKE_DIALOG_CONFIRM_LABEL,
  OPERATORS_REVOKE_DIALOG_DESCRIPTION,
  OPERATORS_REVOKE_DIALOG_TITLE,
  OPERATORS_REVOKE_DONE_MESSAGE,
  OPERATORS_REVOKE_HEADING,
  OPERATORS_REVOKE_SUBMIT_LABEL,
  OPERATORS_ROLE_NAMES,
  OPERATORS_ROLES_LEGEND,
  OPERATORS_ROLES_REQUIRED_MESSAGE,
  OPERATORS_SELF_MESSAGE,
  OPERATORS_STATUS_ACTIVE,
  OPERATORS_STATUS_CLOSED,
  OPERATORS_STATUS_WAITING,
  OPERATORS_TABLE_LABEL,
  OPERATORS_TICKET_HINT,
  OPERATORS_TICKET_LABEL,
  OPERATORS_YOU_LABEL,
  operatorsListHeading,
  RESET_PASSKEY_FAILED_MESSAGE,
  RESET_TICKET_INVALID_MESSAGE,
} from "./messages.js";
import { runPasskeyStep } from "./passkey-step.js";
import { shortId } from "./short-id.js";

type Row = OpsOperatorsListResponse["operators"][number];
type RoleKey = (typeof OPERATOR_ROLE_KEYS)[number];
type Kind = "grant" | "revoke" | "recover" | "roles" | "link";
type Filter = "all" | "active" | "pending" | "window_closed" | "revoked";

type Notice = { id: number; text: string; tone: "success" | "error" };

// `current` is the set the operator holds now, so "Change roles" can tell that nothing changed.
type Action = {
  kind: "revoke" | "recover" | "roles" | "link";
  userId: string;
  roles: RoleKey[];
  current: RoleKey[];
};

// The code lives in this component's state and nowhere else: not in storage, the URL, the title,
// a log or a module variable. Leaving the page unmounts the component, which is what removes it.
type Code = { value: string };

const roleName = (key: string) => OPERATORS_ROLE_NAMES[key] ?? key;

// "Platform admin and Platform support", "A, B and C".
function inWords(keys: readonly string[]): string {
  const names = keys.map(roleName);
  if (names.length <= 1) {
    return names.join("");
  }
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]!}`;
}

// Keep the roles in the contract's order, so the request does not depend on the click order.
const ordered = (keys: readonly string[]): RoleKey[] =>
  OPERATOR_ROLE_KEYS.filter((key) => keys.includes(key));

const STATUS_TONE: Record<string, StatusBadgeTone> = {
  active: "success",
  pending: "warning",
  window_closed: "neutral",
  revoked: "danger",
};

const STATUS_LABEL: Record<string, string> = {
  active: OPERATORS_STATUS_ACTIVE,
  pending: OPERATORS_STATUS_WAITING,
  window_closed: OPERATORS_STATUS_CLOSED,
  revoked: OPERATORS_STATUS_REVOKED,
};

const FILTER_OPTIONS: readonly [Filter, string][] = [
  ["all", OPERATORS_FILTER_ALL],
  ["active", OPERATORS_STATUS_ACTIVE],
  ["pending", OPERATORS_STATUS_WAITING],
  ["window_closed", OPERATORS_STATUS_CLOSED],
  ["revoked", OPERATORS_STATUS_REVOKED],
];

const matchesFilter = (row: Row, filter: Filter): boolean =>
  filter === "all"
    ? row.revokedAt === null
    : filter === "revoked"
      ? row.revokedAt !== null
      : row.roles.some((role) => role.status === filter);

export type OperatorsProps = {
  deps: OpsDeps;
};

export function Operators({ deps }: OperatorsProps) {
  const { sessionClient, ended, operatorCaps } = useAuthState();
  const navigate = useNavigate();
  usePageTitle(OPERATORS_HEADING);
  useFocusHeading();

  const [roster, setRoster] = useState<Row[] | undefined>(undefined);
  const [filter, setFilter] = useState<Filter>("all");
  const [loadFailed, setLoadFailed] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>(undefined);
  const [code, setCode] = useState<Code | undefined>(undefined);
  const [codeCopied, setCodeCopied] = useState(false);

  const [findEmail, setFindEmail] = useState("");
  const [match, setMatch] = useState<string | undefined>(undefined);
  const [findPending, setFindPending] = useState(false);

  const [grantEmail, setGrantEmail] = useState("");
  const [grantTicket, setGrantTicket] = useState("");
  const [grantRoles, setGrantRoles] = useState<RoleKey[]>([]);

  const [action, setAction] = useState<Action | undefined>(undefined);
  const [actionTicket, setActionTicket] = useState("");

  const [dialog, setDialog] = useState<Kind | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const [copiedId, setCopiedId] = useState<string | undefined>(undefined);

  const noticeRef = useRef<HTMLDivElement>(null);
  const codeRef = useRef<HTMLDivElement>(null);
  const actionHeadingRef = useRef<HTMLHeadingElement>(null);
  const grantEmailRef = useRef<HTMLInputElement>(null);
  const counter = useRef(0);
  const running = useRef(false);
  const noticeId = useId();

  const includeRevoked = filter === "revoked";
  const canManage = operatorCaps?.manage === true;
  const canRecover = operatorCaps?.recover === true;
  // Platform security is given only by a platform security operator, so the others never see it.
  const grantable: readonly RoleKey[] = canRecover
    ? OPERATOR_ROLE_KEYS
    : OPERATOR_ROLE_KEYS.filter((key) => key !== "platform_security");

  const say = (text: string, tone: Notice["tone"]) => {
    counter.current += 1;
    setNotice({ id: counter.current, text, tone });
  };

  useEffect(() => {
    if (notice) {
      noticeRef.current?.focus();
    }
  }, [notice]);

  // The revoke and recover form opens below the page's other forms: take focus and show it.
  const actionKey = action ? `${action.kind}:${action.userId}` : undefined;
  useEffect(() => {
    if (actionKey !== undefined) {
      actionHeadingRef.current?.focus();
      actionHeadingRef.current?.scrollIntoView?.({ block: "center" });
    }
  }, [actionKey]);

  useEffect(() => {
    if (code !== undefined) {
      codeRef.current?.focus();
    }
  }, [code]);

  const endSession = useCallback(() => {
    setFindEmail("");
    setGrantEmail("");
    setCode(undefined);
    ended();
    void navigate("/sign-in");
  }, [ended, navigate]);

  const load = useCallback(async () => {
    if (!sessionClient) {
      return;
    }
    // Revoked operators are read only when the filter asks for them.
    const res = await sessionClient.authedPost(
      OPERATOR_PATHS.list,
      includeRevoked ? { includeRevoked: true } : {},
    );
    if (res.kind === "ended") {
      endSession();
      return;
    }
    const parsed =
      res.kind === "response" && res.status === 200
        ? opsOperatorsListResponse.safeParse(res.body)
        : undefined;
    if (parsed?.success) {
      setRoster(parsed.data.operators);
      setLoadFailed(false);
    } else {
      setLoadFailed(true);
    }
  }, [sessionClient, endSession, includeRevoked]);

  useEffect(() => {
    void load();
  }, [load]);

  const findByEmail = async (event: FormEvent) => {
    event.preventDefault();
    if (findPending || !sessionClient) {
      return;
    }
    const address = findEmail.trim();
    if (!looksLikeAddress(address)) {
      say(OPERATORS_ADDRESS_INVALID_MESSAGE, "error");
      return;
    }
    setFindPending(true);
    setNotice(undefined);
    setMatch(undefined);
    try {
      const res = await sessionClient.authedPost(OPERATOR_PATHS.find, { email: address });
      if (res.kind === "ended") {
        endSession();
        return;
      }
      if (res.kind !== "response") {
        say(GENERIC_ERROR_MESSAGE, "error");
        return;
      }
      if (res.status === 200) {
        const userId =
          typeof res.body === "object" && res.body !== null
            ? (res.body as { userId?: unknown }).userId
            : undefined;
        if (typeof userId === "string") {
          setMatch(userId);
          say(OPERATORS_FIND_FOUND_MESSAGE, "success");
          return;
        }
        say(GENERIC_ERROR_MESSAGE, "error");
      } else if (res.status === 404) {
        say(OPERATORS_FIND_NONE_MESSAGE, "success");
      } else if (res.status === 400) {
        say(OPERATORS_ADDRESS_INVALID_MESSAGE, "error");
      } else {
        say(GENERIC_ERROR_MESSAGE, "error");
      }
    } catch {
      say(GENERIC_ERROR_MESSAGE, "error");
    } finally {
      // The address leaves the page after every answer.
      setFindEmail("");
      setFindPending(false);
    }
  };

  const toggle = (list: RoleKey[], key: RoleKey): RoleKey[] =>
    list.includes(key) ? list.filter((k) => k !== key) : ordered([...list, key]);

  const submitGrant = (event: FormEvent) => {
    event.preventDefault();
    if (pending) {
      return;
    }
    if (!TICKET_PATTERN.test(grantTicket.trim())) {
      say(RESET_TICKET_INVALID_MESSAGE, "error");
      return;
    }
    if (!looksLikeAddress(grantEmail.trim())) {
      say(OPERATORS_ADDRESS_INVALID_MESSAGE, "error");
      return;
    }
    if (grantRoles.length === 0) {
      say(OPERATORS_ROLES_REQUIRED_MESSAGE, "error");
      return;
    }
    setNotice(undefined);
    setDialog("grant");
  };

  const submitAction = (event: FormEvent) => {
    event.preventDefault();
    if (pending || !action) {
      return;
    }
    if (!TICKET_PATTERN.test(actionTicket.trim())) {
      say(RESET_TICKET_INVALID_MESSAGE, "error");
      return;
    }
    if (action.kind === "recover" && action.roles.length === 0) {
      say(OPERATORS_ROLES_REQUIRED_MESSAGE, "error");
      return;
    }
    if (action.kind === "roles") {
      if (action.roles.length === 0) {
        say(OPERATORS_CHANGE_ROLES_EMPTY_MESSAGE, "error");
        return;
      }
      if (
        action.roles.length === action.current.length &&
        action.roles.every((role) => action.current.includes(role))
      ) {
        say(OPERATORS_CHANGE_ROLES_UNCHANGED_MESSAGE, "error");
        return;
      }
    }
    setNotice(undefined);
    setDialog(action.kind);
  };

  const startAction = (kind: Action["kind"], row: Row) => {
    setNotice(undefined);
    setActionTicket("");
    const held = ordered(row.roles.map((r) => r.roleKey));
    setAction({ kind, userId: row.userId, roles: held, current: held });
  };

  // A revoked operator is granted again through the grant form: the roles they last held are
  // ticked, and the address is still typed (ADR 0028 D4).
  const regrant = (row: Row) => {
    setGrantRoles(
      ordered(row.roles.map((r) => r.roleKey)).filter((key) => grantable.includes(key)),
    );
    say(OPERATORS_REGRANT_HINT, "success");
    grantEmailRef.current?.focus();
    grantEmailRef.current?.scrollIntoView?.({ block: "center" });
  };

  const copy = async (text: string, done: () => void) => {
    try {
      await navigator.clipboard.writeText(text);
      done();
    } catch {
      // No clipboard: the value stays on the screen to read.
    }
  };

  // One write: the operator's own passkey, then the route. `sent` marks the point after which a lost
  // answer may still have changed something.
  const perform = async (kind: Kind) => {
    if (running.current || !sessionClient) {
      return;
    }
    running.current = true;
    let sent = false;
    setPending(true);
    setNotice(undefined);
    setCode(undefined);
    setCodeCopied(false);
    const grantAddress = grantEmail.trim();
    const grantTicketReference = grantTicket.trim();
    const grantRoleKeys = grantRoles;
    const target = action;
    const targetTicket = actionTicket.trim();

    try {
      const step = await runPasskeyStep(sessionClient, deps, OPERATOR_PATHS.options);
      if (step.kind === "ended") {
        endSession();
        return;
      }
      if (step.kind === "forbidden") {
        setDialog(undefined);
        say(OPERATORS_FORBIDDEN_MESSAGE, "error");
        return;
      }
      if (step.kind === "failed") {
        setDialog(undefined);
        say(GENERIC_ERROR_MESSAGE, "error");
        return;
      }
      if (step.kind === "passkey") {
        setDialog(undefined);
        say(OPERATORS_PASSKEY_CANCELLED_MESSAGE, "error");
        return;
      }

      sent = true;
      const path =
        kind === "grant"
          ? OPERATOR_PATHS.grant
          : kind === "revoke"
            ? OPERATOR_PATHS.revoke
            : kind === "roles"
              ? OPERATOR_PATHS.roles
              : kind === "link"
                ? OPERATOR_PATHS.link
                : OPERATOR_PATHS.recover;
      const body =
        kind === "grant"
          ? {
              email: grantAddress,
              roleKeys: grantRoleKeys,
              ticketReference: grantTicketReference,
              assertion: step.assertion,
            }
          : kind === "revoke" || kind === "link"
            ? {
                userId: target?.userId,
                ticketReference: targetTicket,
                assertion: step.assertion,
              }
            : {
                userId: target?.userId,
                roleKeys: target?.roles ?? [],
                ticketReference: targetTicket,
                assertion: step.assertion,
              };
      const res = await sessionClient.authedPost(path, body);
      setDialog(undefined);

      if (res.kind === "ended") {
        endSession();
        return;
      }
      if (res.kind !== "response") {
        // A lost response: the server may have applied it. For a link, an email may have gone out.
        say(kind === "link" ? OPERATORS_LINK_FAILED_MESSAGE : OPERATORS_LOST_MESSAGE, "error");
        return;
      }

      const word = errorCode(res.body);
      switch (res.status) {
        case 200: {
          if (kind === "revoke") {
            say(OPERATORS_LOST_MESSAGE, "error");
            return;
          }
          const parsed =
            kind === "grant"
              ? opsOperatorGrantResponse.safeParse(res.body)
              : opsOperatorRecoverResponse.safeParse(res.body);
          if (!parsed.success) {
            say(OPERATORS_LOST_MESSAGE, "error");
            return;
          }
          setCode({ value: parsed.data.enrolmentCode });
          done(kind);
          return;
        }
        case 204:
          if (kind === "revoke" || kind === "roles" || kind === "link") {
            say(
              kind === "revoke"
                ? OPERATORS_REVOKE_DONE_MESSAGE
                : kind === "roles"
                  ? OPERATORS_CHANGE_ROLES_DONE_MESSAGE
                  : OPERATORS_LINK_SENT_MESSAGE,
              "success",
            );
            done(kind);
          } else {
            say(OPERATORS_LOST_MESSAGE, "error");
          }
          return;
        case 400:
          say(OPERATORS_BAD_REQUEST_MESSAGE, "error");
          return;
        case 403:
          if (word === "fresh_required") {
            say(RESET_PASSKEY_FAILED_MESSAGE, "error");
          } else if (word === "self") {
            say(OPERATORS_SELF_MESSAGE, "error");
          } else if (word === "forbidden_role") {
            say(OPERATORS_FORBIDDEN_ROLE_MESSAGE, "error");
          } else {
            say(OPERATORS_FORBIDDEN_MESSAGE, "error");
          }
          return;
        case 404:
          say(OPERATORS_NOT_FOUND_MESSAGE, "error");
          return;
        case 502:
          // The send failed, or finished and did not commit: an email may have gone out, and any
          // link in it does not work.
          say(
            kind === "link" || word === "email_failed"
              ? OPERATORS_LINK_FAILED_MESSAGE
              : OPERATORS_FAILED_MESSAGE,
            "error",
          );
          return;
        case 409:
          if (word === "already_operator") {
            say(OPERATORS_ALREADY_OPERATOR_MESSAGE, "error");
          } else if (word === "enrolment_open") {
            say(OPERATORS_ENROLMENT_OPEN_MESSAGE, "error");
          } else if (word === "last_holder") {
            say(OPERATORS_LAST_HOLDER_MESSAGE, "error");
          } else if (word === "empty") {
            say(OPERATORS_CHANGE_ROLES_EMPTY_MESSAGE, "error");
          } else if (word === "unchanged") {
            say(OPERATORS_CHANGE_ROLES_UNCHANGED_MESSAGE, "error");
          } else if (word === "not_active") {
            say(OPERATORS_NOT_ACTIVE_MESSAGE, "error");
          } else if (word === "already_enrolled") {
            say(OPERATORS_ALREADY_ENROLLED_MESSAGE, "error");
          } else {
            say(OPERATORS_FAILED_MESSAGE, "error");
          }
          return;
        default:
          // A 503 after the send succeeded but the commit failed: an email may have gone out.
          say(kind === "link" ? OPERATORS_LINK_FAILED_MESSAGE : OPERATORS_FAILED_MESSAGE, "error");
      }
    } catch {
      setDialog(undefined);
      say(
        sent
          ? kind === "link"
            ? OPERATORS_LINK_FAILED_MESSAGE
            : OPERATORS_LOST_MESSAGE
          : GENERIC_ERROR_MESSAGE,
        "error",
      );
    } finally {
      // The address leaves the form after every outcome. The ticket stays until a success.
      if (kind === "grant") {
        setGrantEmail("");
      }
      running.current = false;
      setPending(false);
    }
  };

  // After a success: the forms are cleared and the table is read again.
  const done = (kind: Kind) => {
    if (kind === "grant") {
      setGrantTicket("");
      setGrantRoles([]);
    } else {
      setAction(undefined);
      setActionTicket("");
    }
    void load();
  };

  const hideCode = () => {
    setCode(undefined);
    setCodeCopied(false);
    focusPageTitle();
  };

  const columns: DataTableColumn<Row>[] = [
    {
      key: "operator",
      header: OPERATORS_COLUMN_OPERATOR,
      primary: true,
      render: (row) => (
        <span className="flex flex-wrap items-center gap-2">
          <span title={row.userId} className="font-mono">
            {shortId(row.userId)}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`${OPERATORS_COPY_LABEL} of ${shortId(row.userId)}`}
            onClick={() => void copy(row.userId, () => setCopiedId(row.userId))}
          >
            {copiedId === row.userId ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            {copiedId === row.userId ? OPERATORS_COPIED_MESSAGE : OPERATORS_COPY_LABEL}
          </Button>
          {row.isYou && <StatusBadge tone="neutral">{OPERATORS_YOU_LABEL}</StatusBadge>}
          {match === row.userId && (
            <StatusBadge tone="success">{OPERATORS_MATCH_LABEL}</StatusBadge>
          )}
        </span>
      ),
    },
    {
      key: "roles",
      header: OPERATORS_COLUMN_ROLES,
      render: (row) => (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {row.roles.map((role) => (
            <li key={role.roleKey} className="flex flex-wrap items-center gap-2">
              <span>{roleName(role.roleKey)}</span>
              <StatusBadge tone={STATUS_TONE[role.status] ?? "neutral"}>
                {role.status === "active" && (
                  <CircleCheck aria-hidden="true" className="size-3.5" />
                )}
                {role.status === "pending" && <Clock aria-hidden="true" className="size-3.5" />}
                {STATUS_LABEL[role.status] ?? role.status}
              </StatusBadge>
              {role.status === "revoked" && row.revokedAt !== null && (
                <span className="text-[13px] text-muted-foreground">
                  {OPERATORS_REVOKED_ON}
                  {formatDateTime(row.revokedAt, row.revokedAt)}
                </span>
              )}
              {role.status !== "active" && role.enrolmentExpiresAt !== null && (
                <span className="text-[13px] text-muted-foreground">
                  {role.status === "pending" ? "until " : "ended "}
                  {formatDateTime(role.enrolmentExpiresAt, role.enrolmentExpiresAt)}
                </span>
              )}
            </li>
          ))}
        </ul>
      ),
    },
    {
      key: "passkeys",
      header: OPERATORS_COLUMN_PASSKEYS,
      render: (row) => row.passkeyCount,
    },
    {
      key: "last",
      header: OPERATORS_COLUMN_LAST_SIGNED_IN,
      render: (row) =>
        row.lastSignedInAt === null
          ? OPERATORS_NEVER_SIGNED_IN
          : formatDateTime(row.lastSignedInAt, row.lastSignedInAt),
    },
    {
      key: "granted",
      header: OPERATORS_COLUMN_GRANTED,
      render: (row) => formatDate(row.grantedAt, row.grantedAt),
    },
    {
      key: "actions",
      header: OPERATORS_COLUMN_ACTIONS,
      srHeader: true,
      render: (row) =>
        row.revokedAt !== null ? (
          canManage ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pending}
              aria-label={`${OPERATORS_REGRANT_BUTTON_LABEL} operator ${shortId(row.userId)}`}
              onClick={() => regrant(row)}
            >
              {OPERATORS_REGRANT_BUTTON_LABEL}
            </Button>
          ) : null
        ) : // Your own row has neither button: the API refuses both for yourself. A row that holds
        // platform security is acted on only by a platform security operator (D1; the API enforces
        // it too), so everyone else gets no button there. Only platform security can recover.
        row.isYou ||
          !canManage ||
          (!canRecover && row.roles.some((r) => r.roleKey === "platform_security")) ? null : (
          <span className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={pending}
              aria-label={`${OPERATORS_REVOKE_BUTTON_LABEL} operator ${shortId(row.userId)}`}
              onClick={() => startAction("revoke", row)}
            >
              {OPERATORS_REVOKE_BUTTON_LABEL}
            </Button>
            {row.roles.some(
              (role) => role.status === "pending" || role.status === "window_closed",
            ) && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                aria-label={`${OPERATORS_LINK_BUTTON_LABEL} to operator ${shortId(row.userId)}`}
                onClick={() => startAction("link", row)}
              >
                {OPERATORS_LINK_BUTTON_LABEL}
              </Button>
            )}
            {row.roles.every((role) => role.status === "active") && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                aria-label={`${OPERATORS_CHANGE_ROLES_BUTTON_LABEL} of operator ${shortId(row.userId)}`}
                onClick={() => startAction("roles", row)}
              >
                {OPERATORS_CHANGE_ROLES_BUTTON_LABEL}
              </Button>
            )}
            {canRecover && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                aria-label={`${OPERATORS_RECOVER_BUTTON_LABEL} operator ${shortId(row.userId)}`}
                onClick={() => startAction("recover", row)}
              >
                {OPERATORS_RECOVER_BUTTON_LABEL}
              </Button>
            )}
          </span>
        ),
    },
  ];

  const shownRows = (roster ?? []).filter((row) => matchesFilter(row, filter));
  const dialogRoles = dialog === "grant" ? grantRoles : (action?.roles ?? []);

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 text-sm text-muted-foreground">{OPERATORS_INTRO_MESSAGE}</p>

      {notice && (
        <Alert
          key={notice.id}
          id={noticeId}
          ref={noticeRef}
          tabIndex={-1}
          role={notice.tone === "success" ? "status" : "alert"}
          variant={notice.tone === "success" ? "default" : "destructive"}
          className="outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {notice.text}
        </Alert>
      )}

      {code !== undefined && (
        <section aria-labelledby="operators-code-heading" className="flex flex-col gap-2">
          <Alert
            ref={codeRef}
            tabIndex={-1}
            role="status"
            className="outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <p className="m-0">{OPERATORS_CODE_INSTRUCTION}</p>
            <p id="operators-code-heading" className="m-0 mt-2 text-sm font-semibold">
              {OPERATORS_CODE_HEADING}
            </p>
            <p className="m-0 font-mono text-xl font-bold tracking-widest break-all select-all">
              {code.value}
            </p>
          </Alert>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => void copy(code.value, () => setCodeCopied(true))}
            >
              {OPERATORS_CODE_COPY_LABEL}
            </Button>
            <Button type="button" variant="outline" onClick={hideCode}>
              {OPERATORS_CODE_HIDE_LABEL}
            </Button>
            {codeCopied && (
              <span role="status" className="text-sm text-muted-foreground">
                {OPERATORS_CODE_COPIED_MESSAGE}
              </span>
            )}
          </div>
        </section>
      )}

      {roster === undefined && !loadFailed && (
        <p role="status" className="text-sm text-muted-foreground">
          {OPERATORS_LOADING_MESSAGE}
        </p>
      )}
      {loadFailed && (
        <Alert role="alert" variant="destructive">
          {GENERIC_ERROR_MESSAGE}
        </Alert>
      )}
      {roster !== undefined && (
        <Panel flush title={operatorsListHeading(shownRows.length)} level={2}>
          <div className="border-b border-border p-4">
            <div className="w-full sm:w-64">
              <Field label={OPERATORS_FILTER_LABEL}>
                <Select value={filter} onChange={(e) => setFilter(e.target.value as Filter)}>
                  {FILTER_OPTIONS.map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          </div>
          {shownRows.length === 0 ? (
            <p className="m-0 p-4 text-sm text-muted-foreground">{OPERATORS_FILTER_NONE_MESSAGE}</p>
          ) : (
            <DataTable
              aria-label={OPERATORS_TABLE_LABEL}
              columns={columns}
              rows={shownRows}
              rowKey={(row) => row.userId}
            />
          )}
        </Panel>
      )}

      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Panel title={OPERATORS_FIND_HEADING} description={OPERATORS_FIND_DESCRIPTION} level={2}>
          <form
            noValidate
            aria-label={OPERATORS_FIND_HEADING}
            onSubmit={(event) => void findByEmail(event)}
            className="flex flex-col gap-3"
          >
            <Field label={OPERATORS_FIND_LABEL}>
              <Input
                type="email"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={findEmail}
                disabled={findPending}
                onChange={(e) => setFindEmail(e.target.value)}
              />
            </Field>
            <div>
              <Button type="submit" variant="outline" disabled={findPending}>
                <Search aria-hidden="true" />
                {OPERATORS_FIND_BUTTON_LABEL}
              </Button>
            </div>
          </form>
        </Panel>

        {canManage && (
          <Panel
            title={OPERATORS_GRANT_HEADING}
            description={OPERATORS_GRANT_DESCRIPTION}
            level={2}
          >
            <form
              noValidate
              aria-label={OPERATORS_GRANT_HEADING}
              onSubmit={submitGrant}
              className="flex flex-col gap-3"
            >
              <Field label={OPERATORS_GRANT_EMAIL_LABEL}>
                <Input
                  ref={grantEmailRef}
                  type="email"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={grantEmail}
                  disabled={pending}
                  onChange={(e) => setGrantEmail(e.target.value)}
                />
              </Field>
              <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
                <legend className="mb-1 p-0 text-sm font-medium text-foreground">
                  {OPERATORS_ROLES_LEGEND}
                </legend>
                {grantable.map((key) => (
                  <Checkbox
                    key={key}
                    label={roleName(key)}
                    checked={grantRoles.includes(key)}
                    disabled={pending}
                    onChange={() => setGrantRoles((list) => toggle(list, key))}
                  />
                ))}
              </fieldset>
              <Field label={OPERATORS_TICKET_LABEL} help={OPERATORS_TICKET_HINT}>
                <Input
                  type="text"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={grantTicket}
                  disabled={pending}
                  onChange={(e) => setGrantTicket(e.target.value)}
                />
              </Field>
              <div>
                <Button type="submit" disabled={pending}>
                  <UserPlus aria-hidden="true" />
                  {OPERATORS_GRANT_BUTTON_LABEL}
                </Button>
              </div>
            </form>
          </Panel>
        )}
      </div>

      {action && (
        <Panel>
          <form
            noValidate
            aria-label={
              action.kind === "revoke"
                ? OPERATORS_REVOKE_HEADING
                : action.kind === "roles"
                  ? OPERATORS_CHANGE_ROLES_HEADING
                  : action.kind === "link"
                    ? OPERATORS_LINK_HEADING
                    : OPERATORS_RECOVER_HEADING
            }
            onSubmit={submitAction}
            className="flex flex-col gap-3"
          >
            <h2
              ref={actionHeadingRef}
              tabIndex={-1}
              className="m-0 text-lg font-semibold text-foreground outline-none"
            >
              {action.kind === "revoke"
                ? OPERATORS_REVOKE_HEADING
                : action.kind === "roles"
                  ? OPERATORS_CHANGE_ROLES_HEADING
                  : action.kind === "link"
                    ? OPERATORS_LINK_HEADING
                    : OPERATORS_RECOVER_HEADING}
              {": "}
              <span className="font-mono">{shortId(action.userId)}</span>
            </h2>
            {(action.kind === "recover" || action.kind === "roles") && (
              <fieldset className="m-0 flex flex-col gap-2 border-0 p-0">
                <legend className="mb-1 p-0 text-sm font-medium text-foreground">
                  {OPERATORS_ROLES_LEGEND}
                </legend>
                {grantable.map((key) => (
                  <Checkbox
                    key={key}
                    label={roleName(key)}
                    checked={action.roles.includes(key)}
                    disabled={pending}
                    onChange={() => setAction({ ...action, roles: toggle(action.roles, key) })}
                  />
                ))}
              </fieldset>
            )}
            <Field label={OPERATORS_TICKET_LABEL} help={OPERATORS_TICKET_HINT}>
              <Input
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                value={actionTicket}
                disabled={pending}
                onChange={(e) => setActionTicket(e.target.value)}
              />
            </Field>
            <div className="flex flex-wrap gap-2">
              <Button
                type="submit"
                variant={
                  action.kind === "roles" || action.kind === "link" ? "default" : "destructive"
                }
                disabled={pending}
              >
                {action.kind === "revoke"
                  ? OPERATORS_REVOKE_SUBMIT_LABEL
                  : action.kind === "roles"
                    ? OPERATORS_CHANGE_ROLES_SUBMIT_LABEL
                    : action.kind === "link"
                      ? OPERATORS_LINK_SUBMIT_LABEL
                      : OPERATORS_RECOVER_SUBMIT_LABEL}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={pending}
                onClick={() => setAction(undefined)}
              >
                {OPERATORS_ACTION_CANCEL_LABEL}
              </Button>
            </div>
          </form>
        </Panel>
      )}

      <ConfirmDialog
        open={dialog !== undefined}
        onOpenChange={(open) => {
          if (!open && !pending) {
            setDialog(undefined);
          }
        }}
        title={
          dialog === "revoke"
            ? OPERATORS_REVOKE_DIALOG_TITLE
            : dialog === "recover"
              ? OPERATORS_RECOVER_DIALOG_TITLE
              : dialog === "roles"
                ? OPERATORS_CHANGE_ROLES_DIALOG_TITLE
                : dialog === "link"
                  ? OPERATORS_LINK_DIALOG_TITLE
                  : OPERATORS_GRANT_DIALOG_TITLE
        }
        description={
          dialog === "revoke"
            ? OPERATORS_REVOKE_DIALOG_DESCRIPTION
            : dialog === "link"
              ? OPERATORS_LINK_DIALOG_DESCRIPTION
              : dialog === "roles"
                ? `This person will hold ${inWords(dialogRoles)}. A role they lose stops on their next request. Their sign-in, passkeys and other roles stay. You confirm with your own passkey next.`
                : dialog === "recover"
                  ? `Every current role and ops passkey of this person is removed. They get ${inWords(dialogRoles)}, waiting for enrolment with a new code. You confirm with your own passkey next.`
                  : `This person gets ${inWords(dialogRoles)} access to operations. They enrol with a code you give them. You confirm with your own passkey next.`
        }
        confirmLabel={
          dialog === "revoke"
            ? OPERATORS_REVOKE_DIALOG_CONFIRM_LABEL
            : dialog === "recover"
              ? OPERATORS_RECOVER_DIALOG_CONFIRM_LABEL
              : dialog === "roles"
                ? OPERATORS_CHANGE_ROLES_DIALOG_CONFIRM_LABEL
                : dialog === "link"
                  ? OPERATORS_LINK_DIALOG_CONFIRM_LABEL
                  : OPERATORS_GRANT_DIALOG_CONFIRM_LABEL
        }
        cancelLabel={OPERATORS_DIALOG_CANCEL_LABEL}
        tone={dialog === "grant" || dialog === "roles" || dialog === "link" ? "default" : "danger"}
        pending={pending}
        onConfirm={() => dialog !== undefined && void perform(dialog)}
      />
    </div>
  );
}
