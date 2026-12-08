import { Panel } from "@community-hub/ui";
import type { ReactNode, Ref } from "react";

import { MemberStatusCell, type MemberStatus } from "./member-actions";

// Users & Roles: the list of users, one row for each user the users list answered with. The page
// builds the rows (the roles they hold here, and the row menu where the caller may use it); this
// file draws them.

export type UserRow = {
  userId: string;
  // True when the details are held back (a child): no name and no email are shown.
  hidden: boolean;
  name: string | null;
  email: string | null;
  status: MemberStatus;
  // The roles the person holds in this community, as the screen labels them.
  roles: readonly string[];
  // The row menu, or null where the caller may not use one.
  menu: ReactNode;
};

export const USERS_TEXT = {
  heading: "Users",
  hidden: "Details hidden",
  noAccount: "No sign-in account",
  noRoles: "No roles",
  none: "No users",
  roles: (roles: readonly string[]) => `Roles: ${roles.join(", ")}`,
} as const;

export function UsersList({
  rows,
  message,
  headingRef,
}: {
  // Null when the list was not answered (refused, or too many users): no rows.
  rows: readonly UserRow[] | null;
  // The message the page shows when the list could not be shown.
  message: string | undefined;
  // The heading takes focus after a removal, when the row that held it is gone.
  headingRef: Ref<HTMLHeadingElement>;
}) {
  return (
    <Panel title={USERS_TEXT.heading} headingRef={headingRef} headingTabIndex={-1}>
      {message ? <p role="status">{message}</p> : null}
      {rows === null ? null : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">{USERS_TEXT.none}</p>
      ) : (
        <ul aria-label={USERS_TEXT.heading}>
          {rows.map((row) => (
            <li
              key={row.userId}
              data-user-id={row.userId}
              className="flex flex-wrap items-center gap-2"
            >
              {row.hidden ? (
                <>
                  <span>{USERS_TEXT.hidden}</span>
                  <span className="text-xs text-muted-foreground">{row.userId}</span>
                </>
              ) : (
                <>
                  {row.name === null ? null : <span>{row.name}</span>}
                  <span>{row.email ?? USERS_TEXT.noAccount}</span>
                </>
              )}
              <MemberStatusCell status={row.status} />
              {row.roles.length === 0 ? (
                <span className="text-sm text-muted-foreground">{USERS_TEXT.noRoles}</span>
              ) : (
                <span>{USERS_TEXT.roles(row.roles)}</span>
              )}
              {row.menu}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
