# ADR 0029: Member status, removal from the organisation and role editing

- Status: accepted (2026-12-08, Abdus Salam answered (a) on O1, O2, O3 and the ADR number; Adnan Bin Hossen approved the spec and plan)
- Date: 2026-12-09
- Spec: docs/specs/2026-12-08-users-roles-parity.md
- Plan: docs/plans/2026-12-08-users-roles-parity.md
- Extends: [ADR 0026](0026-community-memberships-and-session-record.md) (the `app.user_role_communities` function is replaced)
- Definer precedent: [ADR 0020](0020-contact-deletion-definer-purge.md), [ADR 0021](0021-family-deletion-household-key-purge.md), [ADR 0023](0023-staff-2fa-recovery.md) and [ADR 0026](0026-community-memberships-and-session-record.md)
- Related: [ADR 0017](0017-childrens-data-access.md) (the child-field View needs a Community Admin)
- Amends: architecture §11.1 ("Organisation membership")
- See also: [ADR 0039](0039-member-sessions.md) and [ADR 0040](0040-member-self-deletion.md) (app members hold a `mobile_app` membership and no role; Block and Unblock from Contact Details use the deactivate and reactivate routes with `fromApp`, and the account is closed only when nothing else uses it)

## Context

Settings → Users & Roles could create and delete a custom role, grant and revoke roles, and reset a staff member's second factor. A community could not change what an existing custom role may do, stop a staff member using the organisation without taking every role away, or remove a staff member. Laravel has all three: Edit Role, the Active switch on each user, and Delete User.

Each one needs a decision. A core account can belong to several organisations, so Laravel's account-wide "deactivated" flag cannot be copied: one organisation would lock a person out of the others. Removing a member means deleting rows in tables with forced row security, in every community of the organisation, from a request that is scoped to one community. Editing a role lets one person change what every holder of it may do.

The project owner answered O1, O2 and O3 on 2026-12-08. The chunk owner's reviewer decided D1 to D7, and the chunk owner approved them with the spec.

## Decision

1. **Status belongs to the membership (O1).** Migration `0033` adds `app.organisation_members.status` (`active` or `deactivated`, not null, default `active`, a CHECK). A deactivated member keeps every role grant and link on record, so reactivating gives back exactly what they held. `app` may update only that column (`GRANT UPDATE (status)`).
2. **Every grant reader ignores a deactivated member.** A grant held by a member whose status is not `active` is not a grant. The readers that turn grants into a decision are:
   - `loadActor` (`modules/core/access/infrastructure/grants.ts`), which feeds `decide` for the access routes;
   - `holdsPermission` (`holds-permission.ts`);
   - `holdsAnyGrant` (`holds-any-grant.ts`);
   - `isCommunityAdmin` (`community-admin.ts`), which the child-field View depends on (ADR 0017), so a deactivated Community Admin cannot View a child's field;
   - `loadDirectory` and `allows()` in `apps/api/src/access-routes.ts`. `loadDirectory` still returns a deactivated member's grants, because the Users list shows them; `allows()` skips them;
   - the actor side of the second-factor reset (`second-factor-reset.ts`);
   - `app.user_role_communities`, which now joins the member's `app.organisation_members` row with `status = 'active'` in both branches. A deactivated member's communities leave the switcher.

   The check on the target side reads the record whatever the status. An `org_admin` cannot deactivate, reactivate, remove or reset a deactivated `org_owner`, because the owner check on the target does not filter by status.

3. **No new reader can slip in.** `modules/core/access/infrastructure/grant-readers.test.ts` lists every non-test source file under `modules/`, `apps/` and `packages/` that names a grant or link table or its Drizzle identifier, and compares the set with an allow-list where each file has a class (decision reader, display or data, writer, schema) and a reason. A new file fails the test until someone classifies it. `hasGuardianView` (`modules/core/people/infrastructure/access-facts.ts`) has no caller today; the first caller must apply the status rule, and the roadmap says so.
4. **The last owner counts active owners.** `revokeRole` takes `lockOrganisation` before `loadActor` and refuses `last_owner` only when the grant belongs to an active member and no other active `org_owner` remains. Revoking a deactivated owner's grant is allowed while another active owner remains. `findOwner` keeps counting deactivated owners: the ops console's first-owner step uses it to ask whether the organisation has anyone at all, which is not a permission question (pin 34). No organisation can lose its last active owner through these actions: only an owner may act on an owner, and never on themselves.
5. **Edit a custom role (D1).** `access.roles.manage`, and the editor must hold every permission of the role's current set and of its new set. Create already checked the new set and revoke the current set; edit checks both, so an editor cannot raise a role above themselves or strip from other holders a permission they do not hold. The admin draws Edit only when the caller holds the current set. The role gains a free-text `name` and `description` beside its fixed key (D6). Name is unique in a community ignoring case.
6. **Who may deactivate, reactivate and remove (D2).** A holder of `org_owner` or `org_admin` in this organisation. An `org_admin` may not act on an `org_owner`. Never on yourself (`422`). The same helper authorises the second-factor reset and set-up code, and its purpose type is widened for the new actions. Not `access.users.manage`, a community permission, for an action that crosses every community of the organisation.
7. **Remove needs a fresh second factor, spent by the removal (D3).** Deactivation is reversible and edit does not lower anyone's account security, so neither asks. Removal cannot be undone, so the route asks for a fresh factor and spends it. Order in `POST /v1/access/members/remove`:
   1. an app transaction authorises (D2) and checks the target is a member; a refusal returns before anything else is read or spent;
   2. freshness is read (`readFreshnessRefusal`): `fresh_required` or `recovery_session` refuse;
   3. `consumeFreshFactor` spends the factor in its own identity transaction, which commits on its own; a `not_fresh` or `recovery` outcome refuses and removes nothing;
   4. a second app transaction authorises again under the organisation lock, then removes the member and writes the audit row.

   The route cannot hold one app transaction across the identity transaction, so it uses two. The second authorisation exists because a role may change between them. If the second transaction fails, nothing is removed and the factor stays spent (fail closed: the caller checks again). One fresh factor removes one member; a second removal in the same window asks again. Billing is `read` for deactivate and remove, so an organisation whose billing has lapsed can still take a departing member's access away; edit and reactivate are `write`.

8. **Removal is a fourth definer function (O2).** `app.remove_organisation_member(p_user_id)` is owned by `migrator`, `SECURITY DEFINER`, `SET search_path = pg_catalog, app`, `REVOKE ALL … FROM PUBLIC`, `GRANT EXECUTE … TO app`. It raises on a null argument. It is bound to the caller's organisation, the opposite of ADR 0026's function: it raises with its own message unless both `app.org_id` and `app.community_id` are set and non-empty. Every statement carries `org_id = current_setting('app.org_id')::uuid` and none filters on the community, so it reaches every community of that organisation and no other organisation. It deletes the user's community role grants, user links and organisation role grants, then the `organisation_members` row, which satisfies the three foreign keys from `0020`. It returns the number of membership rows deleted.
9. **Three new `migrator` policies, each limited to the transaction's organisation.** `user_links_definer_read` (`FOR SELECT`), and `community_role_grants_definer_delete` and `user_links_definer_delete` (`FOR DELETE`), each `TO migrator USING (org_id = current_setting('app.org_id')::uuid)`. Unlike the `USING (true)` read policies of `0030`, none of them lets `migrator` see or delete another organisation's rows. The organisation tables already allow `migrator` through their `org_isolation` policies. Every table keeps `FORCE ROW LEVEL SECURITY`. Nothing changes for `app` or `PUBLIC`. `app` also gets column grants only: `UPDATE (status)` on `organisation_members` and `UPDATE (name, description)` on `custom_roles`.
10. **One caller.** `modules/core/access/infrastructure/member-removal-caller.test.ts` allows the name `remove_organisation_member` only in migration `0033`, its database test and `modules/core/access/infrastructure/member-removal.ts`, as ADR 0026 limited `user_role_communities`. A second caller, an alias or a string elsewhere fails it.
11. **Another user's sign-in email is not editable on Users & Roles (O3).** Laravel's Edit User has an email field. Changing someone else's sign-in address hands their account to whoever owns the new address, so it is dropped. A person changes their own email in Profile Settings (lane B row B3). The Laravel parity table in the spec records this. Rejected: an admin change confirmed to both addresses, which is a new flow and its own chunk.
12. **Audit.** `access.custom_role.updated`, `access.member.deactivated`, `access.member.reactivated` and `access.member.removed`, each with its own purpose, ids only (the role id or the user id). A repeat deactivate or reactivate is a `200` with no audit row. No name, email, key, role name or description reaches an audit row or a log line.

### Project owner decisions (2026-12-08)

- **O1. Deactivation per organisation, sessions left alone.** (a) `organisation_members.status`, honoured by every grant reader. Rejected: (b) an account-wide flag in `identity`; (c) ending every tenant session as well, which would sign the person out of other organisations and adds nothing, since the next request is refused anyway. Conditions, all met above: the status rule in every reader listed in point 2; `last_owner` counts active owners under `lockOrganisation`.
- **O2. Removal through a fourth definer function bound to the caller's organisation.** (a) as in points 8 to 10. Rejected: (b) remove from this community only, which leaves a member with nothing and other communities' roles in place; (c) one transaction per community, which is not atomic. Conditions, all met above: the ADR 0020, 0021 and 0023 hardening; every new `migrator` policy limited to `app.org_id`; grants and links deleted before the membership; the single-caller test.
- **O3. The admin email edit is dropped** (point 11).

## Consequences

- **Sessions stay valid.** Deactivation and removal do not end a session or block sign-in, because the account may belong to other organisations. A deactivated or removed member's session still exists, but every permission check in this organisation refuses it at the next request, and `POST /v1/access/communities/list` no longer offers the organisation's communities. Their sessions in other organisations are untouched. Laravel deleted the user's mobile tokens; a refused request covers it here.
- **A display lookup still shows a deactivated member's name** (D7): a bulletin author or an activity actor, where a link only turns a user id into a name. Only access decisions honour status.
- **Grants and invitations to a deactivated member are allowed** (D4) and take effect on reactivation. Accepting an invitation writes its grant and leaves the member deactivated. Only Reactivate gives access back.
- **The removal function answers for whichever organisation the transaction names.** It is bound to the organisation in the transaction, not to the caller's right to remove. The authorisation (D2), self check, freshness and audit stay in TypeScript, before the call, and the single-caller test is the control. Loosening it is a decision for the project owner.
- **The new `DELETE TO migrator` policies apply to every `migrator`-owned definer function.** The existing ones (`0020`, `0021`, `0023`, `0025`, `0030`) never delete from `user_links`. `app.record_support_factor_reset` already deletes `community_role_grants` rows under its own organisation guard.
- **The removal function's own `org_id` predicate on `community_role_grants` is defence in depth.** The organisation binding is enforced by the `community_role_grants_definer_delete` policy (pinned, 8a to 8c) and by `community_isolation`. A behaviour test cannot remove the policy and still keep the predicate meaningful, so the predicate is not pinned separately.
- **A removed member keeps their platform account, person record, sessions, audit rows and session events.** Ids that other rows hold for them stay as ids, which are not personal data. Invitation rows are untouched: an invitation the removed member sent is voided when someone tries to accept it, because its inviter no longer holds the role. Re-inviting a removed person works as for anyone new.
- **A deactivated membership in another organisation still counts for the support reset** (`user_in_other_organisation`, `0025`), so a reset for such a person still needs support. They are still a member there.
- **No rule protects the last `community_admin` of a community.** An owner or admin can always grant it again.
- **Rollback.** Migration `0033` is expand-only: it adds columns, a CHECK, an index, two column grants, three policies and one function, and replaces `app.user_role_communities`. Rolling it back drops the `status` column, so every deactivated member becomes active again with the roles they held. Dropping `name` and `description` loses the role names and descriptions; roles keep their keys.
- **Admin: success messages are a status line, not a toast.** The admin has no toast component. "Role <name> updated.", "<name> deactivated.", "<name> reactivated." and "<name> removed from the organisation." appear in a polite live region on the page. The spec says toast.
- **Admin: the Users list is new.** The screen listed grants and links, not users. A Users list with Status, count cards, a search box and a role filter was added, so deactivate, reactivate and remove have a row to act on. Search and the role filter run in the browser on the rows the caller already sees; SQL never filters on email (§1 rule 3).
- **Verified on the staging hostname on 2026-12-26,** in the milestone proof `day-one-proof`: edit role, deactivate (the next request was refused), reactivate and remove. A local browser check (2026-12-09) against a stand-in API with synthetic data passed at 1280px and 375px, light and dark.
- **No new subprocessor, AWS resource or cost.**

## Alternatives considered

- **An account-wide `deactivated` flag in `identity`.** Rejected (O1 (b)): one organisation would lock a person out of every other.
- **Ending the member's sessions on deactivation.** Rejected (O1 (c)): it signs them out of other organisations and adds nothing.
- **Remove from one community only.** Rejected (O2 (b)): the person stays a member with nothing, and other communities keep their roles.
- **One removal transaction per community.** Rejected (O2 (c)): a failure leaves a half-removed member.
- **`access.users.manage` for deactivate, reactivate and remove.** Rejected (D2): a community permission for an organisation-wide action.
- **Editing a role with the new permission set only.** Rejected (D1): an editor could strip a permission they do not hold from other holders, which revoke does not allow.
- **An admin email edit with a confirmation to both addresses.** Rejected (O3 (b)): a new flow, its own chunk.
