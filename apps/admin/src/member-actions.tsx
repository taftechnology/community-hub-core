import { DropdownMenu, type DropdownMenuEntry, StatusBadge } from "@community-hub/ui";

// Users & Roles: the status of a member of the organisation, and the row menu that deactivates,
// reactivates or removes them. The page holds the state and sends the requests; this file holds the
// words, the rule for who sees the menu, and the two small pieces of markup.

export type MemberStatus = "active" | "deactivated" | null;

export type MemberKind = "deactivate" | "reactivate" | "remove";

// "confirm": the dialog is open. "sending": the request is on its way. "fresh": the "Confirm it's you"
// panel is on the page (Remove only; it comes before the dialog).
export type MemberPhase = "fresh" | "confirm" | "sending";

export type MemberState = {
  kind: MemberKind;
  userId: string;
  // The name shown when the action began, so a reload cannot change the words under the person.
  name: string | null;
  phase: MemberPhase;
};

export type MemberMessage = { kind: "done" | "error"; text: string };

// A person's name in these words: their name, else their email, else null ("this user").
export function memberName(user: {
  minor: boolean;
  name: { given: string; family: string } | null;
  email: string | null;
}): string | null {
  if (user.minor) {
    return null;
  }
  if (user.name !== null) {
    const name = `${user.name.given} ${user.name.family}`.trim();
    if (name.length > 0) {
      return name;
    }
  }
  return user.email !== null && user.email.length > 0 ? user.email : null;
}

const VERB: Record<MemberKind, string> = {
  deactivate: "deactivate",
  reactivate: "reactivate",
  remove: "remove",
};

export const MEMBER_TEXT = {
  menu: (name: string | null) => (name === null ? "Actions for this user" : `Actions for ${name}`),
  deactivate: "Deactivate",
  reactivate: "Reactivate",
  remove: "Remove from organisation",
  cancel: "Cancel",
  deactivateTitle: (name: string | null) =>
    name === null ? "Deactivate this user?" : `Deactivate ${name}?`,
  deactivateBody:
    "They will not be able to use any community in this organisation until they are reactivated. Their roles are kept.",
  removeTitle: (name: string | null) =>
    name === null
      ? "Remove this user from the organisation?"
      : `Remove ${name} from the organisation?`,
  removeBody:
    "This takes away every role and link they have in every community of this organisation. Their sign-in account and their contact record stay. This cannot be undone.",
  removeAction: "Remove",
  freshReason: "Do this before you remove someone from the organisation.",
  done: (kind: MemberKind, name: string | null) => {
    const who = name ?? "This user";
    if (kind === "deactivate") {
      return name === null ? "This user was deactivated." : `${who} deactivated.`;
    }
    if (kind === "reactivate") {
      return name === null ? "This user was reactivated." : `${who} reactivated.`;
    }
    return name === null
      ? "This user was removed from the organisation."
      : `${who} removed from the organisation.`;
  },
  network: (kind: MemberKind) => `Couldn't ${VERB[kind]}. Check your connection and try again.`,
  cannot: (kind: MemberKind) => `You can't ${VERB[kind]} this person.`,
  self: (kind: MemberKind) =>
    kind === "remove" ? "You can't remove yourself." : `You can't ${VERB[kind]} yourself.`,
  gone: "This person is no longer a member of the organisation.",
  second: "Your check didn't go through. Try again.",
  recovery:
    "You signed in with a backup code. Sign in again with your app or passkey to remove someone from the organisation.",
  server: "Something went wrong. Try again in a minute.",
  active: "Active",
  inactive: "Inactive",
  notMember: "Not a member",
} as const;

// Who may use the menu on a row (spec D2): an organisation owner or admin, on a member who is not
// themselves, and on an owner only when the caller is an owner. A user with no membership has no menu.
export function mayUseMemberMenu(input: {
  callerId: string | null;
  callerIsOwner: boolean;
  callerIsOwnerOrAdmin: boolean;
  targetId: string;
  targetStatus: MemberStatus;
  targetIsOwner: boolean;
}): boolean {
  if (input.callerId === null || !input.callerIsOwnerOrAdmin) {
    return false;
  }
  if (input.targetStatus === null || input.targetId === input.callerId) {
    return false;
  }
  return !input.targetIsOwner || input.callerIsOwner;
}

// The word that says whether a person may use the organisation: always a word beside the colour.
export function MemberStatusCell({ status }: { status: MemberStatus }) {
  if (status === null) {
    return <span className="text-sm text-muted-foreground">{MEMBER_TEXT.notMember}</span>;
  }
  return status === "active" ? (
    <StatusBadge tone="success">{MEMBER_TEXT.active}</StatusBadge>
  ) : (
    <StatusBadge tone="neutral">{MEMBER_TEXT.inactive}</StatusBadge>
  );
}

// The row menu. The wrapper lets the page find the menu's button to give focus back to it.
export function MemberMenu({
  name,
  status,
  allowReactivate,
  onSelect,
  register,
}: {
  name: string | null;
  status: "active" | "deactivated";
  // Reactivate writes, so it is left out while billing is read-only.
  allowReactivate: boolean;
  onSelect: (kind: MemberKind) => void;
  register: (element: HTMLSpanElement | null) => void;
}) {
  const items: DropdownMenuEntry[] = [];
  if (status === "active") {
    items.push({
      label: MEMBER_TEXT.deactivate,
      onSelect: () => {
        onSelect("deactivate");
      },
    });
  } else if (allowReactivate) {
    items.push({
      label: MEMBER_TEXT.reactivate,
      onSelect: () => {
        onSelect("reactivate");
      },
    });
  }
  if (items.length > 0) {
    items.push({ separator: true });
  }
  items.push({
    label: MEMBER_TEXT.remove,
    destructive: true,
    onSelect: () => {
      onSelect("remove");
    },
  });
  return (
    <span ref={register}>
      <DropdownMenu triggerLabel={MEMBER_TEXT.menu(name)} trigger="Actions" items={items} />
    </span>
  );
}
