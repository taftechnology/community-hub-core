import { Button, Field, Input, Panel, Select, StatCard } from "@community-hub/ui";
import { type ReactNode, type Ref, useRef, useState } from "react";

import { MemberStatusCell, type MemberStatus } from "./member-actions";

// Users & Roles: the list of users, one row for each user the users list answered with. The page
// builds the rows (the roles they hold here, and the row menu where the caller may use it); this
// file draws them, with the four count cards above, and the search box and role filter between
// the cards and the rows. The cards, the search and the filter all work on the loaded rows, in the
// browser.

// A role a user holds here: a built-in role (with its key) or a custom role of the community.
export type RoleRef = {
  // Tells the roles apart: "role:<key>" for a built-in role, "custom:<id>" for a custom one.
  id: string;
  // What the screen calls it.
  label: string;
  // The key of a built-in role; null for a custom role.
  builtInKey: string | null;
};

// A custom role of this community, held by a listed user or not.
export type CustomRoleRef = { id: string; label: string };

export type UserRow = {
  userId: string;
  // True when the details are held back (a child): no name and no email are shown.
  hidden: boolean;
  name: string | null;
  email: string | null;
  status: MemberStatus;
  // The roles the person holds in this community, as the screen labels them.
  roles: readonly string[];
  // The same roles, with what the cards and the filter need.
  roleRefs: readonly RoleRef[];
  // The row menu, or null where the caller may not use one.
  menu: ReactNode;
};

export const USERS_TEXT = {
  heading: "Users",
  hidden: "Details hidden",
  noAccount: "No sign-in account",
  noRoles: "No roles",
  none: "No users",
  noMatch: "No users match your search.",
  clearFilters: "Clear filters",
  search: "Search users",
  filter: "Filter by role",
  allRoles: "All roles",
  totalUsers: "Total users",
  activeUsers: "Active users",
  roleCount: "Roles",
  admins: "Admins",
  roles: (roles: readonly string[]) => `Roles: ${roles.join(", ")}`,
} as const;

// The built-in roles that make a user an admin here (D5).
const ADMIN_ROLE_KEYS: ReadonlySet<string> = new Set(["org_owner", "org_admin", "community_admin"]);

// A row of a list on this page. A name, an address or a role name may be one long word, so the text
// may break and every part of the row may shrink: the row then stays inside a phone screen. The
// list that holds the rows needs `min-w-0` too, or its panel is stretched to the longest word.
export const WRAPPING_ROW = "flex flex-wrap items-center gap-2 break-words *:min-w-0";

function byLabel(a: { label: string }, b: { label: string }): number {
  return a.label.localeCompare(b.label, "en");
}

type RoleOption = { id: string; label: string };

// The roles the filter offers (and the Roles card counts): the built-in roles at least one listed
// user holds, by label, then every custom role of this community, by name.
function roleOptions(
  rows: readonly UserRow[],
  customRoles: readonly CustomRoleRef[],
): { builtIn: RoleOption[]; custom: RoleOption[] } {
  const builtIn = new Map<string, RoleOption>();
  const custom = new Map<string, RoleOption>();
  for (const role of customRoles) {
    custom.set(role.id, { id: role.id, label: role.label });
  }
  for (const row of rows) {
    for (const ref of row.roleRefs) {
      if (ref.builtInKey === null) {
        if (!custom.has(ref.id)) {
          custom.set(ref.id, { id: ref.id, label: ref.label });
        }
      } else if (!builtIn.has(ref.id)) {
        builtIn.set(ref.id, { id: ref.id, label: ref.label });
      }
    }
  }
  return {
    builtIn: [...builtIn.values()].sort(byLabel),
    custom: [...custom.values()].sort(byLabel),
  };
}

function isAdmin(row: UserRow): boolean {
  return (
    row.status === "active" &&
    row.roleRefs.some((ref) => ref.builtInKey !== null && ADMIN_ROLE_KEYS.has(ref.builtInKey))
  );
}

// A row whose details are hidden matches no search term: it has no name and no email to match.
function matchesSearch(row: UserRow, term: string): boolean {
  if (term === "") {
    return true;
  }
  if (row.hidden) {
    return false;
  }
  return [row.name, row.email].some((text) => text !== null && text.toLowerCase().includes(term));
}

export function UsersList({
  rows,
  customRoles,
  message,
  headingRef,
}: {
  // Null when the list was not answered (refused, or too many users): no rows.
  rows: readonly UserRow[] | null;
  // The custom roles of this community, held by a listed user or not.
  customRoles: readonly CustomRoleRef[];
  // The message the page shows when the list could not be shown.
  message: string | undefined;
  // The heading takes focus after a removal, when the row that held it is gone.
  headingRef: Ref<HTMLHeadingElement>;
}) {
  const [searchText, setSearchText] = useState("");
  const [roleId, setRoleId] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  const options = rows === null ? null : roleOptions(rows, customRoles);
  const roleCount = options === null ? 0 : options.builtIn.length + options.custom.length;
  // A role that is no longer offered (the community changed) filters nothing.
  const offered =
    options !== null &&
    [...options.builtIn, ...options.custom].some((option) => option.id === roleId);
  const activeRole = offered ? roleId : "";
  const term = searchText.trim().toLowerCase();
  const shown =
    rows === null
      ? []
      : rows.filter(
          (row) =>
            matchesSearch(row, term) &&
            (activeRole === "" || row.roleRefs.some((ref) => ref.id === activeRole)),
        );

  function clearFilters() {
    setSearchText("");
    setRoleId("");
    searchRef.current?.focus();
  }

  return (
    <Panel title={USERS_TEXT.heading} headingRef={headingRef} headingTabIndex={-1}>
      {message ? <p role="status">{message}</p> : null}
      {rows === null || options === null ? null : (
        <>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <StatCard label={USERS_TEXT.totalUsers} value={rows.length} />
            <StatCard
              label={USERS_TEXT.activeUsers}
              value={rows.filter((row) => row.status === "active").length}
            />
            <StatCard label={USERS_TEXT.roleCount} value={roleCount} />
            <StatCard label={USERS_TEXT.admins} value={rows.filter(isAdmin).length} />
          </div>
          {rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">{USERS_TEXT.none}</p>
          ) : (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={USERS_TEXT.search}>
                  <Input
                    ref={searchRef}
                    value={searchText}
                    onChange={(event) => {
                      setSearchText(event.target.value);
                    }}
                  />
                </Field>
                <Field label={USERS_TEXT.filter}>
                  <Select
                    value={activeRole}
                    onChange={(event) => {
                      setRoleId(event.target.value);
                    }}
                  >
                    <option value="">{USERS_TEXT.allRoles}</option>
                    {[...options.builtIn, ...options.custom].map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
              {shown.length === 0 ? (
                <div className="grid justify-items-start gap-2">
                  <p>{USERS_TEXT.noMatch}</p>
                  <Button type="button" variant="outline" onClick={clearFilters}>
                    {USERS_TEXT.clearFilters}
                  </Button>
                </div>
              ) : (
                <ul aria-label={USERS_TEXT.heading} className="min-w-0">
                  {shown.map((row) => (
                    <li key={row.userId} data-user-id={row.userId} className={WRAPPING_ROW}>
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
            </>
          )}
        </>
      )}
    </Panel>
  );
}
