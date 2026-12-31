import {
  Alert,
  Button,
  Checkbox,
  ConfirmDialog,
  Field,
  Input,
  Panel,
  Select,
  Textarea,
} from "@community-hub/ui";
import { type FormEvent, Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { issueSetupCode, post, resetSecondFactor } from "./api";
import { useBillingStatus } from "./billing-status";
import { useCommunity } from "./community";
import { directoryOrigins, readAccessToken } from "./directory";
import { FreshCheck, useFreshCheckCalls } from "./fresh-check";
import { CommunityEpochContext, ContactPicker, InvitationsSection } from "./invitations";
import {
  MEMBER_TEXT,
  type MemberKind,
  MemberMenu,
  type MemberMessage,
  type MemberState,
  type MemberStatus,
  memberName,
  mayUseMemberMenu,
} from "./member-actions";
import { OneTimeCodeDialog } from "./one-time-code-dialog";
import { usePeopleAccess } from "./people-access";
import {
  type EditableRole,
  holdsEveryPermission,
  readErrorCode,
  ROLE_TEXT,
  RoleEditDialog,
  type RoleEditState,
  type RoleFieldErrors,
  type RoleValues,
  roleUpdated,
  validateRoleFields,
} from "./role-editor";
import { customRoleName, permissionDescription, roleDescription, roleLabel } from "./role-labels";
import { ScreenTitle } from "./screen-title";
import { type RoleRef, type UserRow, UsersList, WRAPPING_ROW } from "./users-list";
import { useWritesOff } from "./writes-off";

type UserNameView = {
  given: string;
  family: string;
};

type UserDetailView = {
  userId: string;
  personId: string | null;
  name: UserNameView | null;
  // The sign-in account's own name, sent only for a member with no linked adult contact. It is a
  // fallback for the contact name and never shown for a hidden row.
  accountName: string | null;
  email: string | null;
  phone: string | null;
  minor: boolean;
  // Marked for a set-up code and no factor yet. An answer without the field means not waiting.
  awaitingSetupCode: boolean;
  // The day of the latest recorded sign-in anywhere on the platform, as an ISO time; null when there
  // is none, and always null for a row whose details are hidden.
  lastSignedInAt: string | null;
  // Whether the person is a member of this organisation, and whether they may use it. Null: no
  // membership row (a link holder), or an answer without the field.
  status: MemberStatus;
  // Only uses the app: a role comes by invitation, so the role form leaves them out. False only
  // when the server says false.
  appOnly: boolean;
};

type UsersView = {
  phoneVisible: boolean;
  users: UserDetailView[];
};

type GrantView = {
  grantId: string;
  scope: string;
  userId: string;
  roleKey: string | null;
  customRoleId: string | null;
  customRoleKey: string | null;
};

type CustomRoleView = EditableRole;

type BuiltInView = {
  roleKey: string;
  permissions: string[];
};

type UserLinkView = {
  userId: string;
  personId: string;
};

type Directory = {
  grants: GrantView[];
  customRoles: CustomRoleView[];
  catalogue: string[];
  builtIn: BuiltInView[];
  userLinks: UserLinkView[];
  permissions: string[];
};

type Notice = "forbidden" | "conflict" | "unavailable";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readStrings(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string");
}

function readGrant(value: unknown): GrantView | undefined {
  if (!isRecord(value) || typeof value.grantId !== "string" || typeof value.userId !== "string") {
    return undefined;
  }
  return {
    grantId: value.grantId,
    scope: typeof value.scope === "string" ? value.scope : "",
    userId: value.userId,
    roleKey: textOrNull(value.roleKey),
    customRoleId: textOrNull(value.customRoleId),
    customRoleKey: textOrNull(value.customRoleKey),
  };
}

function readCustomRole(value: unknown): CustomRoleView | undefined {
  if (!isRecord(value) || typeof value.customRoleId !== "string" || typeof value.key !== "string") {
    return undefined;
  }
  return {
    customRoleId: value.customRoleId,
    key: value.key,
    name: textOrNull(value.name),
    description: textOrNull(value.description),
    permissions: readStrings(value.permissions),
  };
}

function readBuiltIn(value: unknown): BuiltInView | undefined {
  if (!isRecord(value) || typeof value.roleKey !== "string") {
    return undefined;
  }
  return { roleKey: value.roleKey, permissions: readStrings(value.permissions) };
}

function readLink(value: unknown): UserLinkView | undefined {
  if (!isRecord(value) || typeof value.userId !== "string" || typeof value.personId !== "string") {
    return undefined;
  }
  return { userId: value.userId, personId: value.personId };
}

function readDirectory(value: unknown): Directory | undefined {
  if (!isRecord(value) || !Array.isArray(value.grants)) {
    return undefined;
  }
  return {
    grants: value.grants.flatMap((grant) => {
      const read = readGrant(grant);
      return read === undefined ? [] : [read];
    }),
    customRoles: Array.isArray(value.customRoles)
      ? value.customRoles.flatMap((role) => {
          const read = readCustomRole(role);
          return read === undefined ? [] : [read];
        })
      : [],
    catalogue: readStrings(value.catalogue),
    builtIn: Array.isArray(value.builtIn)
      ? value.builtIn.flatMap((role) => {
          const read = readBuiltIn(role);
          return read === undefined ? [] : [read];
        })
      : [],
    userLinks: Array.isArray(value.userLinks)
      ? value.userLinks.flatMap((link) => {
          const read = readLink(link);
          return read === undefined ? [] : [read];
        })
      : [],
    permissions: readStrings(value.permissions),
  };
}

function readUserName(value: unknown): UserNameView | null | undefined {
  if (value === null) {
    return null;
  }
  if (!isRecord(value) || typeof value.given !== "string" || typeof value.family !== "string") {
    return undefined;
  }
  return { given: value.given, family: value.family };
}

function readUserItem(value: unknown): UserDetailView | undefined {
  if (!isRecord(value) || typeof value.userId !== "string" || typeof value.minor !== "boolean") {
    return undefined;
  }
  if (value.personId !== null && typeof value.personId !== "string") {
    return undefined;
  }
  if (value.email !== null && typeof value.email !== "string") {
    return undefined;
  }
  if (value.phone !== null && typeof value.phone !== "string") {
    return undefined;
  }
  const name = readUserName(value.name);
  if (name === undefined) {
    return undefined;
  }
  const accountName =
    typeof value.accountName === "string" && value.accountName.trim().length > 0
      ? value.accountName
      : null;
  if (value.lastSignedInAt !== null) {
    if (
      typeof value.lastSignedInAt !== "string" ||
      Number.isNaN(Date.parse(value.lastSignedInAt))
    ) {
      return undefined;
    }
  }
  return {
    userId: value.userId,
    personId: value.personId,
    name: value.minor ? null : name,
    accountName: value.minor ? null : accountName,
    email: value.minor ? null : value.email,
    phone: value.minor ? null : value.phone,
    minor: value.minor,
    awaitingSetupCode: value.minor ? false : value.awaitingSetupCode === true,
    lastSignedInAt: value.minor ? null : value.lastSignedInAt,
    status: value.status === "active" || value.status === "deactivated" ? value.status : null,
    appOnly: value.appOnly !== false,
  };
}

function readUsers(value: unknown): UsersView | undefined {
  if (!isRecord(value) || typeof value.phoneVisible !== "boolean" || !Array.isArray(value.users)) {
    return undefined;
  }
  const users: UserDetailView[] = [];
  for (const item of value.users) {
    const read = readUserItem(item);
    if (read === undefined) {
      return undefined;
    }
    users.push(read);
  }
  return {
    phoneVisible: value.phoneVisible,
    users,
  };
}

// The date of the user's latest sign-in in the browser's time zone, "Never" when there is none. A row
// whose details are hidden (a minor, or no sign-in account) shows nothing: there it would read as
// "Never" for a person who may have signed in.
function lastSignInLine(user: UserDetailView): string | null {
  if (user.minor || user.email === null) {
    return null;
  }
  if (user.lastSignedInAt === null) {
    return "Last sign-in: Never";
  }
  const date = new Date(user.lastSignedInAt).toLocaleDateString("en-AU", {
    day: "numeric",
    month: "numeric",
    year: "numeric",
  });
  return `Last sign-in: ${date}`;
}

/** Who a grant row is about, in words the row itself shows. */
function rowUserName(userId: string, user: UserDetailView | undefined): string {
  if (user && !user.minor) {
    const name = user.name
      ? `${user.name.given} ${user.name.family}`.trim()
      : user.personId === null
        ? (user.accountName ?? "")
        : "";
    const shown = name || user.email;
    if (shown) {
      return shown;
    }
  }
  return `User without details · ${userId.slice(-4)}`;
}

function renderUserDetails(
  userId: string,
  user: UserDetailView | undefined,
  phoneVisible: boolean,
  showAwaiting = false,
) {
  if (user === undefined) {
    return null;
  }
  if (user.minor) {
    return (
      <>
        <span>Details hidden</span>
        <span className="text-xs text-muted-foreground">{userId}</span>
      </>
    );
  }
  const lastSignIn = lastSignInLine(user);
  const nameText = user.name
    ? `${user.name.given} ${user.name.family}`
    : user.personId === null
      ? (user.accountName ?? "No contact linked")
      : "";
  const emailText = user.email ?? "No sign-in account";
  const phoneText = user.phone ?? "—";

  return (
    <>
      {nameText ? <span>{nameText}</span> : null}
      <span>
        <span className="sr-only">Email: </span>
        {emailText}
      </span>
      {phoneVisible ? (
        <span>
          <span className="sr-only">Phone: </span>
          {phoneText}
        </span>
      ) : null}
      {lastSignIn !== null ? <span>{lastSignIn}</span> : null}
      {showAwaiting && user.awaitingSetupCode ? (
        <span className="text-sm font-medium text-foreground">{ISSUE_TEXT.awaiting}</span>
      ) : null}
      <span className="text-xs text-muted-foreground">{userId}</span>
    </>
  );
}

function userOptionLabel(user: UserDetailView): string {
  if (!user.minor && user.name) {
    const name = `${user.name.given} ${user.name.family}`.trim();
    if (name.length > 0) {
      return name;
    }
  }
  if (!user.minor && user.accountName) {
    return user.accountName;
  }
  if (!user.minor && user.email) {
    return user.email;
  }
  return `User without details · ${user.userId.slice(-4)}`;
}

const APP_ONLY_NOTE =
  "People who only use the app are not listed. To give one a role, invite them and leave the contact empty: theirs is already linked.";

function UserSelect({
  rows,
  value,
  onChange,
}: {
  rows: readonly UserDetailView[] | undefined;
  value: string;
  onChange: (userId: string) => void;
}) {
  const options = rows ?? [];
  const emptyList = rows !== undefined && rows.length === 0;
  return (
    <>
      <Field label="User">
        <Select
          value={options.length === 0 ? "" : value}
          disabled={options.length === 0}
          onChange={(event) => {
            onChange(event.target.value);
          }}
        >
          {options.length === 0 ? <option value=""> </option> : null}
          {options.map((user) => (
            <option key={user.userId} value={user.userId}>
              {userOptionLabel(user)}
            </option>
          ))}
        </Select>
      </Field>
      {emptyList ? (
        <p>
          <a href="#invite-user">Invite someone first</a>
        </p>
      ) : null}
    </>
  );
}

// What a grant's role is called: a custom role by its name (its key when it has none), a built-in
// role by its label.
function grantRoleText(grant: GrantView, customRoles: readonly CustomRoleView[]): string {
  if (grant.customRoleId !== null) {
    const custom = customRoles.find((item) => item.customRoleId === grant.customRoleId);
    if (custom !== undefined) {
      return customRoleName(custom);
    }
  }
  return roleLabel(grant.roleKey ?? grant.customRoleKey ?? "");
}

function grantLine(grant: GrantView, customRoles: readonly CustomRoleView[]): string {
  return `${grant.userId} ${grantRoleText(grant, customRoles)}`.trim();
}

// Reset two-factor (staff two-factor recovery): the words of the confirmation and of every answer.
const RESET_TEXT = {
  title: "Reset two-factor?",
  description:
    "This removes their authenticator app, passkeys and backup codes, and signs them out of the admin. The next time they sign in with an email code, they need a set-up code before they can set up two-factor again. You will see the set-up code once.",
  action: "Reset two-factor",
  cancel: "Cancel",
  ownerNote: "Only an owner or Community Hub support can reset an owner's two-factor.",
  freshReason: "Do this before you reset someone's two-factor.",
  done: "Two-factor was reset. They have been signed out of the admin.",
  give: "Two-factor was reset. Give this code to the person by phone or in person. It works once and expires in 7 days. It will not be shown again.",
  support: "Only Community Hub support can reset this person's two-factor. Contact support.",
  recovery:
    "You signed in with a backup code. Sign in again with your app or passkey to reset someone's two-factor.",
  cannot: "You can't reset this person's two-factor.",
  network: "Couldn't reset. Check your connection and try again.",
  server: "Something went wrong. Try again in a minute.",
  noCode:
    "Two-factor was reset, but no set-up code arrived. If this person's row says Awaiting set-up code, use Issue set-up code there.",
  second: "Your check didn't go through. Try again.",
} as const;

// Issue set-up code (staff 2FA set-up code): the words of the action, the dialog and every answer.
const ISSUE_TEXT = {
  awaiting: "Awaiting set-up code",
  action: "Issue set-up code",
  title: "Set-up code",
  give: "Give this code to the person by phone or in person. It works once and expires in 7 days. It will not be shown again.",
  done: "A set-up code was issued. It was shown once and will not be shown again.",
  freshReason: "Do this before you issue a set-up code.",
  support: "This person must be issued a code by Community Hub support. Contact support.",
  notRequired: "This person no longer needs a set-up code.",
  self: "You can't issue a set-up code to yourself.",
  recovery:
    "You signed in with a backup code. Sign in again with your app or passkey to issue a set-up code.",
  cannot: "You can't issue a set-up code to this person.",
  failed: "We couldn't issue a code. Try again.",
  second: "Your check didn't go through. Try again.",
} as const;

// "sending": the request is on its way. "fresh": the "Confirm it's you" panel is on the page.
// "retrying": the one retry is on its way. "shown": the dialog holds the code, of an issue or of a
// reset. The code lives in this state only, and closing the dialog replaces the state with null, so
// nothing keeps it.
type IssueState =
  | { userId: string; phase: "sending" | "fresh" | "retrying" }
  | { userId: string; phase: "shown"; code: string; from: "issue" | "reset" };

// The code of a successful issue answer, or null when the body has none.
async function readIssuedCode(response: Response): Promise<string | null> {
  try {
    const data: unknown = await response.json();
    return isRecord(data) && typeof data.code === "string" && data.code !== "" ? data.code : null;
  } catch {
    return null;
  }
}

// "confirm": the dialog is open. "sending": the first request is on its way, dialog still open.
// "fresh": the "Confirm it's you" panel is on the page. "retrying": the one retry is on its way.
type ResetPhase = "confirm" | "sending" | "fresh" | "retrying";
type ResetState = { userId: string; phase: ResetPhase } | null;
type ResetMessage = { kind: "done" | "error"; text: string };

// The error code of a reset answer: `{ "error": "<code>" }`, or null when there is no body.
async function readResetCode(response: Response): Promise<string | null> {
  try {
    const data: unknown = await response.json();
    return isRecord(data) && typeof data.error === "string" ? data.error : null;
  } catch {
    return null;
  }
}

function ResetFreshCheck({
  onPassed,
  onCancel,
  reason = RESET_TEXT.freshReason,
}: {
  onPassed: () => void;
  onCancel: () => void;
  reason?: string;
}) {
  const calls = useFreshCheckCalls();
  return (
    <FreshCheck
      level={2}
      reason={reason}
      loading={calls.loading}
      hasApp={calls.hasApp}
      passkeyUsable={calls.passkeyUsable}
      onCode={async (code) => {
        const outcome = await calls.onCode(code);
        if (outcome === "passed") {
          onPassed();
        }
        return outcome;
      }}
      onPasskey={async () => {
        const outcome = await calls.onPasskey();
        if (outcome === "passed") {
          onPassed();
        }
        return outcome;
      }}
      onCancel={onCancel}
    />
  );
}

type Outcome = "ok" | Notice | "signed-out" | "payment-required";

function outcomeOf(response: Response | "unavailable"): Outcome {
  if (response === "unavailable") {
    return "unavailable";
  }
  if (response.status === 401) {
    return "signed-out";
  }
  if (response.status === 402) {
    return "payment-required";
  }
  if (response.status === 403) {
    return "forbidden";
  }
  if (response.status === 409) {
    return "conflict";
  }
  if (response.status === 200) {
    return "ok";
  }
  return "unavailable";
}

export function UsersRolesPage() {
  const [token, setToken] = useState(() => readAccessToken());
  const { slug, version } = useCommunity();
  const { readiness } = useBillingStatus();
  const { readOnly, writesOff, refused } = useWritesOff();
  // Why the service refused a change, in the words every screen uses.
  const [refusal, setRefusal] = useState<string | null>(null);
  const [readOnlyBlocked, setReadOnlyBlocked] = useState(false);
  const [directory, setDirectory] = useState<Directory | undefined>(undefined);
  const [users, setUsers] = useState<UsersView | undefined>(undefined);
  const [notice, setNotice] = useState<Notice | undefined>(undefined);
  const [usersMessage, setUsersMessage] = useState<string | undefined>(undefined);
  const [grantUserId, setGrantUserId] = useState("");
  const [linkUserId, setLinkUserId] = useState("");
  const [linkPersonId, setLinkPersonId] = useState<string | null>(null);
  const [role, setRole] = useState("");
  const [customKey, setCustomKey] = useState("");
  const [customName, setCustomName] = useState("");
  const [customDescription, setCustomDescription] = useState("");
  const [createErrors, setCreateErrors] = useState<RoleFieldErrors>({});
  const [createNotice, setCreateNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [edit, setEdit] = useState<RoleEditState | null>(null);
  const [roleMessage, setRoleMessage] = useState<ResetMessage | undefined>(undefined);
  const editButtons = useRef(new Map<string, HTMLButtonElement>());
  const editFocusBack = useRef<string | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const origins = directoryOrigins();
  const generation = useRef(0);
  const epoch = useRef(0);
  // The generation of the role write that is on its way, so one write is sent at a time.
  const busy = useRef<number | null>(null);
  const seenCommunity = useRef({ slug, version });
  if (seenCommunity.current.slug !== slug || seenCommunity.current.version !== version) {
    seenCommunity.current = { slug, version };
    epoch.current += 1;
  }

  const isReadOnly = readOnly || readOnlyBlocked;
  const hideWrites = readiness === "loading" || writesOff || readOnlyBlocked;

  // Reset two-factor. The action is open to an organisation owner or admin whose own id is known,
  // also when billing is read-only (a colleague must still be recoverable).
  const { access } = usePeopleAccess();
  const callerId = access.userId;
  const callerIsOwner = access.roles.orgOwner;
  const mayReset = callerId !== null && (access.roles.orgOwner || access.roles.orgAdmin);
  const [reset, setReset] = useState<ResetState>(null);
  const [resetMessage, setResetMessage] = useState<ResetMessage | undefined>(undefined);
  const resetButtons = useRef(new Map<string, HTMLButtonElement>());
  // Issue set-up code: the same people may issue as may reset, and the answers use the same banner.
  const [issue, setIssue] = useState<IssueState | null>(null);
  const issueButtons = useRef(new Map<string, HTMLButtonElement>());
  const focusBack = useRef<
    { kind: "reset" | "issue" | "member"; userId: string } | { kind: "heading" } | null
  >(null);
  // The heading of the users list: focus goes here when the row an action was on is gone.
  const usersHeading = useRef<HTMLHeadingElement>(null);
  // Deactivate, reactivate and remove: one at a time, and not while a reset or a set-up code is open.
  const [member, setMember] = useState<MemberState | null>(null);
  const [memberMessage, setMemberMessage] = useState<MemberMessage | undefined>(undefined);
  const memberMenus = useRef(new Map<string, HTMLSpanElement>());
  // The action the dialog last showed, so its words stay while it closes.
  const shownMember = useRef<MemberState | null>(null);
  if (member !== null) {
    shownMember.current = member;
  }

  // When the dialog or the check has closed, focus goes back to the row's action.
  useLayoutEffect(() => {
    if (reset !== null || issue !== null || member !== null || focusBack.current === null) {
      return;
    }
    const back = focusBack.current;
    focusBack.current = null;
    let element: HTMLElement | null | undefined;
    if (back.kind === "heading") {
      element = usersHeading.current;
    } else if (back.kind === "member") {
      element = memberMenus.current.get(back.userId)?.querySelector("button");
    } else {
      element = (back.kind === "issue" ? issueButtons : resetButtons).current.get(back.userId);
    }
    if (element?.isConnected) {
      element.focus();
    }
  }, [reset, issue, member, resetMessage, memberMessage]);

  // The row menu gives focus back to its button when it closes, after the check has taken it. So
  // once the check for a removal is on the page, focus goes to the check's heading again.
  const checkingMember = member?.kind === "remove" && member.phase === "fresh";
  const memberCheck = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!checkingMember) {
      return;
    }
    const frame = requestAnimationFrame(() => {
      memberCheck.current?.querySelector<HTMLElement>("[tabindex='-1']")?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [checkingMember]);

  // When the edit dialog has closed, focus goes back to the role's Edit button.
  useLayoutEffect(() => {
    if (edit !== null || editFocusBack.current === null) {
      return;
    }
    const element = editButtons.current.get(editFocusBack.current);
    editFocusBack.current = null;
    if (element?.isConnected) {
      element.focus();
    }
  }, [edit]);

  function show(outcome: Notice | "signed-out"): void {
    if (outcome === "signed-out") {
      setToken(null);
      setIssue(null);
      setDirectory(undefined);
      setUsers(undefined);
      setUsersMessage(undefined);
      return;
    }
    setNotice(outcome);
  }

  async function load(communitySlug: string, isCurrent: () => boolean = () => true): Promise<void> {
    const response = await post("/v1/access/grants/list", { communitySlug });
    if (!isCurrent()) {
      return;
    }
    const outcome = outcomeOf(response);
    if (outcome !== "ok" || response === "unavailable") {
      if (!isCurrent()) {
        return;
      }
      show(outcome === "ok" || outcome === "payment-required" ? "unavailable" : outcome);
      return;
    }
    try {
      const body: unknown = await response.json();
      if (!isCurrent()) {
        return;
      }
      const parsed = readDirectory(body);
      if (parsed === undefined) {
        setNotice("unavailable");
        return;
      }
      setNotice(undefined);
      setDirectory(parsed);

      if (!parsed.permissions.includes("access.users.view")) {
        setUsers(undefined);
        setUsersMessage(undefined);
        return;
      }

      const usersResponse = await post("/v1/access/users/list", { communitySlug });
      if (!isCurrent()) {
        return;
      }

      if (usersResponse === "unavailable") {
        setUsers(undefined);
        setUsersMessage("Details unavailable. Try again.");
        return;
      }

      if (usersResponse.status === 401) {
        show("signed-out");
        return;
      }

      if (usersResponse.status === 403) {
        setUsers(undefined);
        setUsersMessage(undefined);
        return;
      }

      if (usersResponse.status === 409) {
        setUsers(undefined);
        setUsersMessage("Too many users to show details");
        return;
      }

      if (usersResponse.status !== 200) {
        setUsers(undefined);
        setUsersMessage("Details unavailable. Try again.");
        return;
      }

      try {
        const usersBody: unknown = await usersResponse.json();
        if (!isCurrent()) {
          return;
        }

        const parsedUsers = readUsers(usersBody);
        if (parsedUsers === undefined) {
          setUsers(undefined);
          setUsersMessage("Details unavailable. Try again.");
          return;
        }

        setUsers(parsedUsers);
        setUsersMessage(undefined);
      } catch {
        if (!isCurrent()) {
          return;
        }
        setUsers(undefined);
        setUsersMessage("Details unavailable. Try again.");
      }
    } catch {
      if (!isCurrent()) {
        return;
      }
      setNotice("unavailable");
    }
  }

  useEffect(() => {
    const mine = ++generation.current;
    setReset(null);
    setIssue(null);
    setResetMessage(undefined);
    setMember(null);
    setMemberMessage(undefined);
    setEdit(null);
    setRoleMessage(undefined);
    setCreateErrors({});
    setCreateNotice(null);
    setCreating(false);
    editFocusBack.current = null;
    focusBack.current = null;
    setDirectory(undefined);
    setNotice(undefined);
    setUsers(undefined);
    setUsersMessage(undefined);
    setReadOnlyBlocked(false);
    setRefusal(null);
    if (slug) {
      void load(slug, () => generation.current === mine);
    }
  }, [slug, version]);

  // A 402 or a 423 on a write: the sentence to show, or null for any other answer.
  function writeRefused(response: Response): string | null {
    const words = refused(response);
    if (words !== null && response.status === 402) {
      setReadOnlyBlocked(true);
      setNotice(undefined);
    }
    return words;
  }

  async function mutate(path: string, body: unknown): Promise<void> {
    if (hideWrites) {
      return;
    }
    setRefusal(null);
    const mine = generation.current;
    const isCurrent = () => generation.current === mine;
    const response = await post(path, body);
    if (!isCurrent()) {
      return;
    }
    const words = response === "unavailable" ? null : writeRefused(response);
    if (words !== null) {
      setRefusal(words);
      return;
    }
    const outcome = outcomeOf(response);
    if (outcome !== "ok") {
      // A 402 was answered above.
      show(outcome === "payment-required" ? "unavailable" : outcome);
      return;
    }
    await load(slug, isCurrent);
  }

  // Creates a custom role. A refusal that names a field shows under that field. An answer that
  // arrives after the community changed is dropped, after the write and after its body is read.
  async function createRole(): Promise<void> {
    const mine = generation.current;
    if (busy.current === mine || hideWrites) {
      return;
    }
    const errors = validateRoleFields({
      key: customKey,
      name: customName,
      description: customDescription,
    });
    setCreateErrors(errors);
    setCreateNotice(null);
    if (Object.keys(errors).length > 0) {
      return;
    }
    const isCurrent = () => generation.current === mine;
    busy.current = mine;
    setCreating(true);
    try {
      const response = await post("/v1/access/custom-roles", {
        communitySlug: slug,
        key: customKey,
        name: customName.trim(),
        description: customDescription.trim(),
        permissions: [...selected],
      });
      if (!isCurrent()) {
        return;
      }
      if (response === "unavailable") {
        setCreateNotice(ROLE_TEXT.network);
        return;
      }
      if (response.status === 200) {
        setCustomKey("");
        setCustomName("");
        setCustomDescription("");
        setSelected(new Set());
        await load(slug, isCurrent);
        return;
      }
      if (response.status === 401) {
        show("signed-out");
        return;
      }
      const words = writeRefused(response);
      if (words !== null) {
        setCreateNotice(words);
        return;
      }
      if (response.status === 403) {
        show("forbidden");
        return;
      }
      if (response.status === 400 || response.status === 409) {
        const code = await readErrorCode(response);
        if (!isCurrent()) {
          return;
        }
        if (response.status === 409 && code === "duplicate_name") {
          setCreateErrors({ name: ROLE_TEXT.duplicateName });
        } else if (response.status === 409) {
          show("conflict");
        } else if (code === "invalid_name") {
          setCreateErrors({ name: ROLE_TEXT.invalidName });
        } else if (code === "invalid_description") {
          setCreateErrors({ description: ROLE_TEXT.invalidDescription });
        } else {
          setCreateNotice(ROLE_TEXT.createFailed);
        }
        return;
      }
      setCreateNotice(ROLE_TEXT.server);
    } finally {
      if (busy.current === mine) {
        busy.current = null;
      }
      if (isCurrent()) {
        setCreating(false);
      }
    }
  }

  function openEdit(role: CustomRoleView): void {
    if (edit !== null) {
      return;
    }
    setRoleMessage(undefined);
    setEdit({ role, saving: false, errors: {}, notice: null });
  }

  function closeEdit(): void {
    if (edit === null || edit.saving) {
      return;
    }
    editFocusBack.current = edit.role.customRoleId;
    setEdit(null);
  }

  // Saves the open role. The dialog keeps what the person typed when the service refuses. An answer
  // that arrives after the community changed is dropped, after the write and after its body is read.
  async function saveEdit(values: RoleValues): Promise<void> {
    const mine = generation.current;
    if (edit === null || edit.saving || busy.current === mine || hideWrites) {
      return;
    }
    const role = edit.role;
    const isCurrent = () => generation.current === mine;
    const fail = (errors: RoleFieldErrors, text: string | null): void => {
      setEdit({ role, saving: false, errors, notice: text });
    };
    busy.current = mine;
    setEdit({ role, saving: true, errors: {}, notice: null });
    try {
      const response = await post("/v1/access/custom-roles/update", {
        communitySlug: slug,
        customRoleId: role.customRoleId,
        name: values.name,
        description: values.description,
        permissions: values.permissions,
      });
      if (!isCurrent()) {
        return;
      }
      if (response === "unavailable") {
        fail({}, ROLE_TEXT.network);
        return;
      }
      if (response.status === 200) {
        editFocusBack.current = role.customRoleId;
        setEdit(null);
        setRoleMessage({ kind: "done", text: roleUpdated(values.name) });
        await load(slug, isCurrent);
        return;
      }
      if (response.status === 401) {
        setEdit(null);
        show("signed-out");
        return;
      }
      const words = writeRefused(response);
      if (words !== null) {
        // The dialog stays with what was typed.
        fail({}, words);
        return;
      }
      if (response.status === 404) {
        setEdit(null);
        setRoleMessage({ kind: "error", text: ROLE_TEXT.gone });
        await load(slug, isCurrent);
        return;
      }
      if (response.status === 403) {
        fail({}, ROLE_TEXT.forbidden);
        return;
      }
      if (response.status === 400 || response.status === 409) {
        const code = await readErrorCode(response);
        if (!isCurrent()) {
          return;
        }
        if (response.status === 409 && code === "duplicate_name") {
          fail({ name: ROLE_TEXT.duplicateName }, null);
        } else if (response.status === 400 && code === "invalid_name") {
          fail({ name: ROLE_TEXT.invalidName }, null);
        } else if (response.status === 400 && code === "invalid_description") {
          fail({ description: ROLE_TEXT.invalidDescription }, null);
        } else {
          fail({}, ROLE_TEXT.invalid);
        }
        return;
      }
      fail({}, ROLE_TEXT.server);
    } finally {
      if (busy.current === mine) {
        busy.current = null;
      }
    }
  }

  // Asks the service to reset one person's two-factor. A `403 fresh_required` opens the check once;
  // when it passes the request is sent once more, and a second `fresh_required` is an error.
  async function sendReset(userId: string, retried: boolean): Promise<void> {
    const mine = generation.current;
    const isCurrent = () => generation.current === mine;
    const response = await resetSecondFactor({ communitySlug: slug, userId });
    if (!isCurrent()) {
      return;
    }
    const finish = (message: ResetMessage): void => {
      focusBack.current = { kind: "reset", userId };
      setResetMessage(message);
      setReset(null);
    };
    // The reset may have happened without a code reaching this page: the list is read again, so
    // the row shows that the person is waiting and offers a new one.
    if (response === "unavailable") {
      finish({ kind: "error", text: RESET_TEXT.network });
      await load(slug, isCurrent);
      return;
    }
    if (response.status === 200 || response.status === 204) {
      const code = await readIssuedCode(response);
      if (!isCurrent()) {
        return;
      }
      if (code === null) {
        finish({ kind: "error", text: RESET_TEXT.noCode });
      } else {
        setReset(null);
        setIssue({ userId, phase: "shown", code, from: "reset" });
      }
      await load(slug, isCurrent);
      return;
    }
    if (response.status === 401) {
      setReset(null);
      show("signed-out");
      return;
    }
    if (response.status === 409) {
      const code = await readResetCode(response);
      if (!isCurrent()) {
        return;
      }
      finish({
        kind: "error",
        text: code === "support_required" ? RESET_TEXT.support : RESET_TEXT.server,
      });
      return;
    }
    if (response.status === 403) {
      const code = await readResetCode(response);
      if (!isCurrent()) {
        return;
      }
      if (code === "fresh_required") {
        if (retried) {
          finish({ kind: "error", text: RESET_TEXT.second });
        } else {
          // The dialog closes and the check shows on the page, as the child View hosts it.
          setReset({ userId, phase: "fresh" });
        }
        return;
      }
      finish({
        kind: "error",
        text: code === "recovery_session" ? RESET_TEXT.recovery : RESET_TEXT.cannot,
      });
      return;
    }
    if (response.status === 404 || response.status === 422) {
      finish({ kind: "error", text: RESET_TEXT.cannot });
      return;
    }
    finish({ kind: "error", text: RESET_TEXT.server });
    await load(slug, isCurrent);
  }

  function askReset(userId: string): void {
    if (reset !== null || issue !== null || member !== null) {
      return;
    }
    setResetMessage(undefined);
    setReset({ userId, phase: "confirm" });
  }

  function cancelReset(): void {
    if (reset === null) {
      return;
    }
    focusBack.current = { kind: "reset", userId: reset.userId };
    setReset(null);
  }

  function confirmReset(): void {
    if (reset === null || reset.phase !== "confirm") {
      return;
    }
    setReset({ userId: reset.userId, phase: "sending" });
    void sendReset(reset.userId, false);
  }

  function checkPassed(): void {
    if (reset === null || reset.phase !== "fresh") {
      return;
    }
    setReset({ userId: reset.userId, phase: "retrying" });
    void sendReset(reset.userId, true);
  }

  // Asks the service to issue a set-up code. A 403 fresh_required opens the check once; when it
  // passes the request is sent once more, and a second fresh_required is an error. A 200 opens the
  // dialog with the code, and the code is held nowhere else.
  async function sendIssue(userId: string, retried: boolean): Promise<void> {
    const mine = generation.current;
    const isCurrent = () => generation.current === mine;
    const response = await issueSetupCode({ communitySlug: slug, userId });
    if (!isCurrent()) {
      return;
    }
    const finish = (message: ResetMessage): void => {
      focusBack.current = { kind: "issue", userId };
      setResetMessage(message);
      setIssue(null);
    };
    if (response === "unavailable") {
      finish({ kind: "error", text: ISSUE_TEXT.failed });
      return;
    }
    if (response.status === 200) {
      const code = await readIssuedCode(response);
      if (!isCurrent()) {
        return;
      }
      if (code === null) {
        finish({ kind: "error", text: ISSUE_TEXT.failed });
        return;
      }
      setIssue({ userId, phase: "shown", code, from: "issue" });
      return;
    }
    if (response.status === 401) {
      setIssue(null);
      show("signed-out");
      return;
    }
    if (response.status === 409 || response.status === 403 || response.status === 422) {
      const code = await readResetCode(response);
      if (!isCurrent()) {
        return;
      }
      if (response.status === 409) {
        let text: string = ISSUE_TEXT.failed;
        if (code === "support_required") {
          text = ISSUE_TEXT.support;
        } else if (code === "setup_code_not_required") {
          text = ISSUE_TEXT.notRequired;
        }
        finish({ kind: "error", text });
        return;
      }
      if (response.status === 422) {
        finish({
          kind: "error",
          text: code === "self_issue" ? ISSUE_TEXT.self : ISSUE_TEXT.cannot,
        });
        return;
      }
      if (code === "fresh_required") {
        if (retried) {
          finish({ kind: "error", text: ISSUE_TEXT.second });
        } else {
          setIssue({ userId, phase: "fresh" });
        }
        return;
      }
      finish({
        kind: "error",
        text: code === "recovery_session" ? ISSUE_TEXT.recovery : ISSUE_TEXT.cannot,
      });
      return;
    }
    if (response.status === 404) {
      finish({ kind: "error", text: ISSUE_TEXT.cannot });
      return;
    }
    finish({ kind: "error", text: ISSUE_TEXT.failed });
  }

  function askIssue(userId: string): void {
    if (reset !== null || issue !== null || member !== null) {
      return;
    }
    setResetMessage(undefined);
    setIssue({ userId, phase: "sending" });
    void sendIssue(userId, false);
  }

  function cancelIssueCheck(): void {
    if (issue === null || issue.phase !== "fresh") {
      return;
    }
    focusBack.current = { kind: "issue", userId: issue.userId };
    setIssue(null);
  }

  function issueCheckPassed(): void {
    if (issue === null || issue.phase !== "fresh") {
      return;
    }
    setIssue({ userId: issue.userId, phase: "retrying" });
    void sendIssue(issue.userId, true);
  }

  // Closing the dialog drops the code: the state goes back to null, and the page says only what
  // was done.
  function closeIssued(): void {
    if (issue === null || issue.phase !== "shown") {
      return;
    }
    focusBack.current = { kind: issue.from, userId: issue.userId };
    setResetMessage({
      kind: "done",
      text: issue.from === "reset" ? RESET_TEXT.done : ISSUE_TEXT.done,
    });
    setIssue(null);
  }

  // Deactivate, reactivate or remove one member. An answer that arrives after the community changed
  // is dropped, after the write and after its body is read.
  async function sendMember(kind: MemberKind, userId: string, name: string | null): Promise<void> {
    const mine = generation.current;
    const isCurrent = () => generation.current === mine;
    // Focus goes back to the row's menu button, or to the Users heading where the row is gone.
    const finish = (message: MemberMessage, rowGone = false): void => {
      focusBack.current = rowGone ? { kind: "heading" } : { kind: "member", userId };
      setMemberMessage(message);
      setMember(null);
    };
    const response = await post(`/v1/access/members/${kind}`, { communitySlug: slug, userId });
    if (!isCurrent()) {
      return;
    }
    if (response === "unavailable") {
      finish({ kind: "error", text: MEMBER_TEXT.network(kind) });
      return;
    }
    if (response.status === 200) {
      finish({ kind: "done", text: MEMBER_TEXT.done(kind, name) }, kind === "remove");
      await load(slug, isCurrent);
      return;
    }
    if (response.status === 401) {
      setMember(null);
      show("signed-out");
      return;
    }
    const words = writeRefused(response);
    if (words !== null) {
      finish({ kind: "error", text: words });
      return;
    }
    if (response.status === 403 || response.status === 422) {
      const code = await readErrorCode(response);
      if (!isCurrent()) {
        return;
      }
      let text: string = MEMBER_TEXT.cannot(kind);
      if (response.status === 422) {
        text = code === "self" ? MEMBER_TEXT.self(kind) : text;
      } else if (kind === "remove" && code === "fresh_required") {
        text = MEMBER_TEXT.second;
      } else if (kind === "remove" && code === "recovery_session") {
        text = MEMBER_TEXT.recovery;
      }
      finish({ kind: "error", text });
      return;
    }
    if (response.status === 404) {
      finish({ kind: "error", text: MEMBER_TEXT.gone }, true);
      await load(slug, isCurrent);
      return;
    }
    finish({ kind: "error", text: MEMBER_TEXT.server });
  }

  // A choice in a row's menu. Reactivate acts at once; Deactivate asks first; Remove asks for the
  // fresh check, and then asks.
  function startMember(kind: MemberKind, userId: string): void {
    if (member !== null || reset !== null || issue !== null) {
      return;
    }
    const found = users?.users.find((item) => item.userId === userId);
    const name = found === undefined ? null : memberName(found);
    setMemberMessage(undefined);
    if (kind === "reactivate") {
      setMember({ kind, userId, name, phase: "sending" });
      void sendMember(kind, userId, name);
      return;
    }
    setMember({ kind, userId, name, phase: kind === "remove" ? "fresh" : "confirm" });
  }

  function cancelMember(): void {
    if (member === null || member.phase === "sending") {
      return;
    }
    focusBack.current = { kind: "member", userId: member.userId };
    setMember(null);
  }

  function confirmMember(): void {
    if (member === null || member.phase !== "confirm") {
      return;
    }
    setMember({ ...member, phase: "sending" });
    void sendMember(member.kind, member.userId, member.name);
  }

  // The check passed. Only the check that is still on the page moves on: one that passes after the
  // community changed finds the state gone and does nothing.
  function memberCheckPassed(fresh: MemberState): void {
    setMember((current) => (current === fresh ? { ...fresh, phase: "confirm" } : current));
  }

  function toggle(permission: string): void {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(permission)) {
        next.delete(permission);
      } else {
        next.add(permission);
      }
      return next;
    });
  }

  if (origins === undefined) {
    return (
      <>
        <ScreenTitle>Users & Roles</ScreenTitle>
        <p>Directory unavailable</p>
      </>
    );
  }

  if (token === null) {
    return (
      <>
        <ScreenTitle>Users & Roles</ScreenTitle>
        <p>Sign in required</p>
        <Link to="/sign-in">Sign in</Link>
      </>
    );
  }

  const permissions = directory?.permissions ?? [];
  const limitReached = directory !== undefined && directory.customRoles.length >= 20;
  const canManageRoles =
    directory !== undefined && directory.permissions.includes("access.roles.manage");
  const canManageUsers =
    directory !== undefined && directory.permissions.includes("access.users.manage");
  const canViewUsersAndRoles =
    permissions.includes("access.users.view") && permissions.includes("access.roles.view");

  const usersById = new Map((users?.users ?? []).map((user) => [user.userId, user]));

  // A person is an owner when they hold any organisation-owner grant in this list, so an admin
  // sees the owner note on every one of that person's rows. The action sits on a person's first row.
  const ownerIds = new Set(
    (directory?.grants ?? []).filter((item) => item.roleKey === "org_owner").map((i) => i.userId),
  );
  const firstGrantOf = new Map<string, string>();
  for (const item of directory?.grants ?? []) {
    if (!firstGrantOf.has(item.userId)) {
      firstGrantOf.set(item.userId, item.grantId);
    }
  }
  const phoneVisible = users?.phoneVisible ?? false;

  // The users list: one row for each user the list answered with, in its order. The status and the
  // row menu sit here, on the user's own row.
  const callerIsOwnerOrAdmin = access.roles.orgOwner || access.roles.orgAdmin;
  function userRow(user: UserDetailView): UserRow {
    const allowed = mayUseMemberMenu({
      callerId,
      callerIsOwner,
      callerIsOwnerOrAdmin,
      targetId: user.userId,
      targetStatus: user.status,
      targetIsOwner: ownerIds.has(user.userId),
    });
    const roles = new Set<string>();
    const roleRefs = new Map<string, RoleRef>();
    for (const grant of directory?.grants ?? []) {
      if (grant.userId === user.userId) {
        const label = grantRoleText(grant, directory?.customRoles ?? []);
        roles.add(label);
        if (grant.customRoleId !== null) {
          roleRefs.set(`custom:${grant.customRoleId}`, {
            id: `custom:${grant.customRoleId}`,
            label,
            builtInKey: null,
          });
        } else if (grant.roleKey !== null) {
          roleRefs.set(`role:${grant.roleKey}`, {
            id: `role:${grant.roleKey}`,
            label,
            builtInKey: grant.roleKey,
          });
        }
      }
    }
    return {
      userId: user.userId,
      // A row is hidden when the person is a child, or when the server withheld the details of a user
      // linked to a child or a person who cannot be shown (no name and no email, from a non-admin caller).
      hidden: user.minor || (user.name === null && user.email === null),
      // The contact name when there is one; otherwise the sign-in account's name, never for a child.
      name:
        (user.name === null ? null : `${user.name.given} ${user.name.family}`.trim() || null) ??
        (user.minor ? null : user.accountName),
      email: user.email,
      status: user.status,
      roles: [...roles],
      roleRefs: [...roleRefs.values()],
      menu:
        allowed && user.status !== null ? (
          <MemberMenu
            name={memberName(user)}
            status={user.status}
            allowReactivate={!hideWrites}
            onSelect={(kind) => {
              startMember(kind, user.userId);
            }}
            register={(element) => {
              if (element === null) {
                memberMenus.current.delete(user.userId);
              } else {
                memberMenus.current.set(user.userId, element);
              }
            }}
          />
        ) : null,
    };
  }

  const userRows = users?.users;
  const selectableUsers = userRows ?? [];
  // An app-only member gets a role by invitation only, so the role form does not offer them.
  const roleRows = userRows?.filter((user) => !user.appOnly);
  const grantSelectId = roleRows?.some((user) => user.userId === grantUserId)
    ? grantUserId
    : (roleRows?.[0]?.userId ?? "");
  const linkSelectId = selectableUsers.some((user) => user.userId === linkUserId)
    ? linkUserId
    : (selectableUsers[0]?.userId ?? "");
  const canPickContact = directory?.permissions.includes("people.view") ?? false;
  const typedCustom = directory?.customRoles.find((item) => item.key === role);

  return (
    <CommunityEpochContext.Provider value={epoch}>
      <>
        <ScreenTitle>Users & Roles</ScreenTitle>
        {isReadOnly ? (
          <Alert live="polite">
            <span>Read-only until billing is settled</span>{" "}
            <Link to="/settings/general">General Settings</Link>
          </Alert>
        ) : null}
        {refusal === null ? null : <Alert variant="destructive">{refusal}</Alert>}
        {notice === "forbidden" ? <p>You cannot manage roles</p> : null}
        {notice === "conflict" ? <p>That change was rejected</p> : null}
        {notice === "unavailable" ? <p>Directory unavailable</p> : null}
        {roleMessage === undefined ? null : roleMessage.kind === "done" ? (
          // The message names a role, and a name may be one long word.
          <Alert live="polite" className="break-words">
            {roleMessage.text}
          </Alert>
        ) : (
          <Alert variant="destructive" live="polite">
            {roleMessage.text}
          </Alert>
        )}
        {resetMessage === undefined ? null : resetMessage.kind === "done" ? (
          <Alert live="polite">{resetMessage.text}</Alert>
        ) : (
          <Alert variant="destructive">{resetMessage.text}</Alert>
        )}
        {memberMessage === undefined ? null : memberMessage.kind === "done" ? (
          // The message names a person, and a name may be one long word.
          <Alert live="polite" className="break-words">
            {memberMessage.text}
          </Alert>
        ) : (
          <Alert variant="destructive">{memberMessage.text}</Alert>
        )}
        {reset?.phase === "fresh" ? (
          <ResetFreshCheck onPassed={checkPassed} onCancel={cancelReset} />
        ) : null}
        {member?.kind === "remove" && member.phase === "fresh" ? (
          <div ref={memberCheck}>
            <ResetFreshCheck
              reason={MEMBER_TEXT.freshReason}
              onPassed={() => {
                memberCheckPassed(member);
              }}
              onCancel={cancelMember}
            />
          </div>
        ) : null}
        <ConfirmDialog
          open={
            (member?.kind === "deactivate" || member?.kind === "remove") &&
            (member.phase === "confirm" || member.phase === "sending")
          }
          onOpenChange={(next) => {
            if (!next && member?.phase === "confirm") {
              cancelMember();
            }
          }}
          title={
            shownMember.current?.kind === "remove"
              ? MEMBER_TEXT.removeTitle(shownMember.current.name)
              : MEMBER_TEXT.deactivateTitle(shownMember.current?.name ?? null)
          }
          description={
            shownMember.current?.kind === "remove"
              ? MEMBER_TEXT.removeBody
              : MEMBER_TEXT.deactivateBody
          }
          confirmLabel={
            shownMember.current?.kind === "remove"
              ? MEMBER_TEXT.removeAction
              : MEMBER_TEXT.deactivate
          }
          cancelLabel={MEMBER_TEXT.cancel}
          tone="danger"
          pending={member?.phase === "sending"}
          onConfirm={confirmMember}
        />
        {issue?.phase === "fresh" ? (
          <ResetFreshCheck
            reason={ISSUE_TEXT.freshReason}
            onPassed={issueCheckPassed}
            onCancel={cancelIssueCheck}
          />
        ) : null}
        <OneTimeCodeDialog
          title={ISSUE_TEXT.title}
          message={
            issue?.phase === "shown" && issue.from === "reset" ? RESET_TEXT.give : ISSUE_TEXT.give
          }
          code={issue?.phase === "shown" ? issue.code : null}
          onClose={closeIssued}
        />
        <ConfirmDialog
          open={reset?.phase === "confirm" || reset?.phase === "sending"}
          onOpenChange={(next) => {
            // A request already on its way cannot be called back, so the dialog stays until it
            // is answered.
            if (!next && reset?.phase === "confirm") {
              cancelReset();
            }
          }}
          title={RESET_TEXT.title}
          description={RESET_TEXT.description}
          confirmLabel={RESET_TEXT.action}
          cancelLabel={RESET_TEXT.cancel}
          tone="danger"
          pending={reset?.phase === "sending"}
          onConfirm={confirmReset}
        />
        {edit === null ? null : (
          <RoleEditDialog
            edit={edit}
            catalogue={directory?.catalogue ?? []}
            held={permissions}
            onSave={(values) => {
              void saveEdit(values);
            }}
            onClose={closeEdit}
          />
        )}
        <InvitationsSection
          permissions={directory?.permissions ?? []}
          hideWrites={hideWrites}
          builtIn={directory?.builtIn ?? []}
          customRoles={directory?.customRoles ?? []}
          onSend={() => {
            setResetMessage(undefined);
          }}
        />
        {directory === undefined ? null : (
          <>
            {users === undefined && usersMessage === undefined ? null : (
              <UsersList
                rows={users === undefined ? null : users.users.map(userRow)}
                customRoles={directory.customRoles.map((custom) => ({
                  id: `custom:${custom.customRoleId}`,
                  label: customRoleName(custom),
                }))}
                message={usersMessage}
                headingRef={usersHeading}
              />
            )}
            {directory.grants.length === 0 ? (
              <Panel>
                <p>No role grants</p>
              </Panel>
            ) : (
              <Panel>
                <ul className="min-w-0">
                  {directory.grants.map((grant) => {
                    const user = usersById.get(grant.userId);
                    const roleText = grantRoleText(grant, directory.customRoles);
                    return (
                      <li key={grant.grantId} className={WRAPPING_ROW}>
                        {user ? (
                          <>
                            {renderUserDetails(grant.userId, user, phoneVisible, true)}
                            <span>{roleText}</span>
                          </>
                        ) : (
                          <span>{grantLine(grant, directory.customRoles)}</span>
                        )}
                        {mayReset && grant.userId !== callerId ? (
                          ownerIds.has(grant.userId) && !callerIsOwner ? (
                            <span className="basis-full text-sm text-muted-foreground">
                              {RESET_TEXT.ownerNote}
                            </span>
                          ) : firstGrantOf.get(grant.userId) === grant.grantId ? (
                            <Button
                              type="button"
                              variant="outline"
                              aria-label={`${RESET_TEXT.action} for ${user ? userOptionLabel(user) : "this person"}`}
                              disabled={reset !== null || issue !== null || member !== null}
                              focusableWhenDisabled
                              ref={(element) => {
                                if (element === null) {
                                  resetButtons.current.delete(grant.userId);
                                } else {
                                  resetButtons.current.set(grant.userId, element);
                                }
                              }}
                              onClick={() => {
                                askReset(grant.userId);
                              }}
                            >
                              {RESET_TEXT.action}
                            </Button>
                          ) : null
                        ) : null}
                        {mayReset &&
                        grant.userId !== callerId &&
                        user?.awaitingSetupCode === true &&
                        !(ownerIds.has(grant.userId) && !callerIsOwner) &&
                        firstGrantOf.get(grant.userId) === grant.grantId ? (
                          <Button
                            type="button"
                            variant="outline"
                            aria-label={`${ISSUE_TEXT.action} for ${userOptionLabel(user)}`}
                            disabled={reset !== null || issue !== null || member !== null}
                            focusableWhenDisabled
                            ref={(element) => {
                              if (element === null) {
                                issueButtons.current.delete(grant.userId);
                              } else {
                                issueButtons.current.set(grant.userId, element);
                              }
                            }}
                            onClick={() => {
                              askIssue(grant.userId);
                            }}
                          >
                            {ISSUE_TEXT.action}
                          </Button>
                        ) : null}
                        {canManageRoles && !hideWrites ? (
                          <Button
                            type="button"
                            aria-label={`Revoke ${roleText} from ${rowUserName(grant.userId, user)}`}
                            onClick={() => {
                              void mutate("/v1/access/grants/revoke", {
                                communitySlug: slug,
                                grantId: grant.grantId,
                                scope: grant.scope === "community" ? "community" : "organisation",
                              });
                            }}
                          >
                            Revoke
                          </Button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </Panel>
            )}
            {directory.customRoles.length === 0 ? null : (
              <Panel>
                <ul className="min-w-0">
                  {directory.customRoles.map((customRole) => (
                    <li key={customRole.customRoleId} className={WRAPPING_ROW}>
                      <span>{customRoleName(customRole)}</span>
                      {customRole.name === null ? null : (
                        <span className="text-sm text-muted-foreground">{customRole.key}</span>
                      )}
                      <span className="basis-full text-sm text-muted-foreground">
                        {customRole.description ?? ROLE_TEXT.noDescription}
                      </span>
                      <span>{customRole.permissions.join(" ")}</span>
                      {canManageRoles &&
                      !hideWrites &&
                      holdsEveryPermission(permissions, customRole) ? (
                        <Button
                          type="button"
                          aria-label={`${ROLE_TEXT.edit} ${customRoleName(customRole)}`}
                          disabled={edit !== null}
                          focusableWhenDisabled
                          ref={(element) => {
                            if (element === null) {
                              editButtons.current.delete(customRole.customRoleId);
                            } else {
                              editButtons.current.set(customRole.customRoleId, element);
                            }
                          }}
                          onClick={() => {
                            openEdit(customRole);
                          }}
                        >
                          {ROLE_TEXT.edit}
                        </Button>
                      ) : null}
                      {canManageRoles && !hideWrites ? (
                        <Button
                          type="button"
                          aria-label={`Delete custom role ${customRoleName(customRole)}`}
                          onClick={() => {
                            void mutate("/v1/access/custom-roles/delete", {
                              communitySlug: slug,
                              customRoleId: customRole.customRoleId,
                            });
                          }}
                        >
                          Delete custom role
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </Panel>
            )}
            {directory.builtIn.length === 0 ? null : (
              <Panel>
                <ul className="min-w-0">
                  {directory.builtIn.map((builtIn) => (
                    <li key={builtIn.roleKey} className={WRAPPING_ROW}>
                      {roleLabel(builtIn.roleKey)} {builtIn.permissions.join(" ")}
                      {roleDescription(builtIn.roleKey) === undefined ? null : (
                        <span className="basis-full text-sm text-muted-foreground">
                          {roleDescription(builtIn.roleKey)}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </Panel>
            )}
            {directory.userLinks.length === 0 ? null : (
              <Panel>
                <ul className="min-w-0">
                  {directory.userLinks.map((link) => {
                    const user = usersById.get(link.userId);
                    return (
                      <li key={link.userId} className={WRAPPING_ROW}>
                        {user ? (
                          renderUserDetails(link.userId, user, phoneVisible)
                        ) : (
                          <>
                            {link.userId} {link.personId}
                          </>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </Panel>
            )}
            {limitReached ? <p>Custom role limit reached</p> : null}
            {limitReached ||
            !canManageRoles ||
            // A refused role stays on the page with what was typed; only its button goes.
            (hideWrites &&
              customKey === "" &&
              customName === "" &&
              customDescription === "" &&
              selected.size === 0) ? null : (
              <Panel>
                <form
                  className="grid gap-4"
                  onSubmit={(event: FormEvent<HTMLFormElement>) => {
                    event.preventDefault();
                    void createRole();
                  }}
                >
                  {createNotice === null ? null : (
                    <Alert variant="destructive" live="polite">
                      {createNotice}
                    </Alert>
                  )}
                  <Field
                    label="Custom role key"
                    {...(createErrors.key === undefined ? {} : { error: createErrors.key })}
                  >
                    <Input
                      value={customKey}
                      onChange={(event) => {
                        setCustomKey(event.target.value);
                      }}
                    />
                  </Field>
                  <Field
                    label="Name"
                    {...(createErrors.name === undefined ? {} : { error: createErrors.name })}
                  >
                    <Input
                      value={customName}
                      onChange={(event) => {
                        setCustomName(event.target.value);
                      }}
                    />
                  </Field>
                  <Field
                    label="Description"
                    {...(createErrors.description === undefined
                      ? {}
                      : { error: createErrors.description })}
                  >
                    <Textarea
                      value={customDescription}
                      onChange={(event) => {
                        setCustomDescription(event.target.value);
                      }}
                    />
                  </Field>
                  {directory.catalogue.map((permission) => {
                    const description = permissionDescription(permission);
                    const describedBy =
                      description === undefined
                        ? undefined
                        : `permission-${permission}-description`;
                    return (
                      <Fragment key={permission}>
                        <Checkbox
                          label={permission}
                          checked={selected.has(permission)}
                          onChange={() => {
                            toggle(permission);
                          }}
                          {...(describedBy === undefined
                            ? {}
                            : { "aria-describedby": describedBy })}
                        />
                        {description === undefined ? null : (
                          <p id={describedBy} className="m-0 text-sm text-muted-foreground">
                            {description}
                          </p>
                        )}
                      </Fragment>
                    );
                  })}
                  {hideWrites ? null : (
                    <Button className="justify-self-start" type="submit" disabled={creating}>
                      Create custom role
                    </Button>
                  )}
                </form>
              </Panel>
            )}
            {canManageRoles && canViewUsersAndRoles && (!hideWrites || role !== "") ? (
              <Panel>
                <form
                  className="grid gap-4"
                  onSubmit={(event: FormEvent<HTMLFormElement>) => {
                    event.preventDefault();
                    if (!grantSelectId) {
                      return;
                    }
                    const custom = directory.customRoles.find((item) => item.key === role);
                    void mutate(
                      "/v1/access/grants",
                      custom === undefined
                        ? { communitySlug: slug, userId: grantSelectId, roleKey: role }
                        : {
                            communitySlug: slug,
                            userId: grantSelectId,
                            customRoleId: custom.customRoleId,
                          },
                    );
                  }}
                >
                  <UserSelect rows={roleRows} value={grantSelectId} onChange={setGrantUserId} />
                  {roleRows !== undefined && roleRows.length < selectableUsers.length ? (
                    <p className="m-0 text-sm text-muted-foreground">{APP_ONLY_NOTE}</p>
                  ) : null}
                  <Field
                    label="Role"
                    {...(typedCustom?.name == null
                      ? {}
                      : { help: `Custom role: ${typedCustom.name}` })}
                  >
                    <Input
                      value={role}
                      onChange={(event) => {
                        setRole(event.target.value);
                      }}
                    />
                  </Field>
                  {hideWrites ? null : (
                    <Button className="justify-self-start" type="submit">
                      Grant
                    </Button>
                  )}
                </form>
              </Panel>
            ) : null}
            {canManageUsers && canViewUsersAndRoles && (!hideWrites || linkPersonId !== null) ? (
              <Panel>
                <form
                  className="grid gap-4"
                  onSubmit={(event: FormEvent<HTMLFormElement>) => {
                    event.preventDefault();
                    if (!linkSelectId || !linkPersonId) {
                      return;
                    }
                    void mutate("/v1/access/user-links", {
                      communitySlug: slug,
                      userId: linkSelectId,
                      personId: linkPersonId,
                    });
                  }}
                >
                  <UserSelect rows={userRows} value={linkSelectId} onChange={setLinkUserId} />
                  {canPickContact ? <ContactPicker onSelect={setLinkPersonId} /> : null}
                  <div className="flex flex-wrap gap-2" hidden={hideWrites}>
                    <Button type="submit">Link</Button>
                    <Button
                      type="button"
                      onClick={() => {
                        if (!linkSelectId) {
                          return;
                        }
                        void mutate("/v1/access/user-links/delete", {
                          communitySlug: slug,
                          userId: linkSelectId,
                        });
                      }}
                    >
                      Unlink
                    </Button>
                  </div>
                </form>
              </Panel>
            ) : null}
          </>
        )}
      </>
    </CommunityEpochContext.Provider>
  );
}
