# ADR 0040: A parishioner deletes their own account

- Status: accepted (2026-12-17, Abdus Salam)
- Date: 2026-12-17
- Spec: docs/specs/2026-12-17-member-sign-in.md
- Plan: docs/plans/2026-12-17-member-sign-in.md
- Amends: [ADR 0020](0020-contact-deletion-definer-purge.md) (a contact linked to an account is never deleted) and [ADR 0029](0029-member-status-and-removal.md) (one caller removes a membership)
- Amended by: [ADR 0044](0044-guardians-in-the-app.md) point 7 (points 1, 6 and 9 below: family members added in the app); [ADR 0053](0053-pastoral-notes.md) (pastoral notes on the person, and on a family that goes with them, are erased too)
- Definer precedent: [ADR 0026](0026-community-memberships-and-session-record.md) point 2
- Related: [ADR 0021](0021-family-deletion-household-key-purge.md) (household purge), [ADR 0039](0039-member-sessions.md) (member sessions)

## Context

The app stores require that a person who can make an account in an app can also delete it from the app. The installed Parish Hub app calls `DELETE /api/mobile/account`, and Laravel deletes the parishioner's records at once.

Core has no way to do this:

- ADR 0020's purge waits 720 hours, and skips any contact linked to an account.
- ADR 0029 allows one caller to remove a membership.
- No production code removes an identity account.

The project owner decided on 2026-12-17 that self-deletion is immediate, as in Laravel, with a confirmation email and an audit row holding IDs only. Staff are refused, and donations are kept.

## Decision

1. **One definer function, `app.self_delete_member(p_user)`**, running in the member's community scope. It follows ADR 0026 point 2: `SECURITY DEFINER`, `search_path = pg_catalog, app`, `OWNER TO migrator`, `REVOKE ALL FROM PUBLIC`, `GRANT EXECUTE TO app`.
   - **Guards:** a tenant scope is set; the account holds no organisation or community role in that organisation; the account has a link in the community; the linked contact is not a minor's only visible guardian.
   - **What it deletes, for that one contact,** with the statements copied from the 0045 purge: group memberships, guardian links, tags, activity, life events, RSVPs and form submissions. Then it voids every pending invitation for the contact, live or expired (a live one would otherwise block the delete), and clears the contact from all other invitations, deletes the contact, and deletes the household (its guardian links, keys and row) if the household is left empty. Then it deletes the link, and the membership when no other link remains in the organisation.
   - **What it returns:** one boolean, whether the account still has a membership or a role in any organisation. That is the only cross-organisation fact it reads.
   - **A second, read-only definer, `app.member_account_in_use(p_user)`,** holds that rule in one place: it returns those three checks, needs no tenant scope and changes nothing, with the same owner, search path and grants. `self_delete_member` returns it, and the runbook close (`apps/api/src/member-close.ts`) calls it to refuse an account that is still used. A pin test keeps those two callers the only ones.
2. **ADR 0020 is amended.** The account holder may delete their own linked contact at once, without the 720-hour wait. Staff deletion of a linked contact is still refused.
3. **ADR 0029 is amended.** Self-deletion removes the member's own link and membership through this function. `app.remove_organisation_member` keeps its single caller.
4. **The account is closed, not deleted.** When the boolean is false and the account is no operator, the identity module closes it in TypeScript, in one transaction:
   - it encrypts the placeholder `deleted-<account id>@invalid` the way addresses are encrypted, and computes its index, so the index is unique to the account and matches no real sign-in;
   - it rewrites the account's address, index and name;
   - it rewrites the addresses on the account's address-change rows the same way;
   - it ends every session.

   The row and its append-only sign-in history stay. This is not a definer function, because only TypeScript can encrypt and index an address. The identity role can already update those rows.

5. **Per community.** A parishioner deletes their data in the community they are signed in to, as Laravel did for its single community. Their data in any other organisation, and the account itself, stay until that is deleted too.
6. **Refusals.**
   - **Staff:** any role in that organisation, or an operator grant, gets `staff_account`. A role in another organisation keeps the account open instead.
   - **A minor's only guardian** gets `sole_guardian`, so no child is left without a guardian on the parish records. Laravel did not refuse.
7. **Kept:** donations, for 7 years, with the donor's name, email address and address index on them, encrypted as today. They are not linked to the contact.
   - Status note (2026-12-27, [ADR 0051](0051-volunteer-check-record-outlives-the-contact.md)): a volunteer's check record is kept too, with the name and birth date each check was made with. The volunteer's documents and other details go at once. The confirmation email says that the parish may keep the record of volunteer checks (migration `0073`).
   - Status note (2026-12-28): the contact's memberships, with their terms and email log lines, go too (migration `0075`), and a repeating membership payment is asked to stop. The record of an online membership payment stays for 7 years, as a donation's does, and is linked to nobody.
   - Status note (2026-12-29): the contact's shop orders are unlinked, and their phone and note are erased (migration `0078`). The order stays for 7 years with the buyer's name and email, as the record of a payment.
   - Status note (2027-01-01, [ADR 0055](0055-gifts-by-hand.md)): a gift can now be linked to a contact and hold a note. The link and the note are cleared (migration `0082`). The donation stays as described above.
8. **The confirmation email** is sent after the commit, to the address read before it. A failed email or a failed close is logged and does not undo the deletion. A failed close leaves the account with nothing to reach, and a runbook step closes it.
9. **Audit:** `access.member.self_deleted`, actor `user`, with the account id and the deleted contact's id only.
   - Status note (2026-12-21, [ADR 0044](0044-guardians-in-the-app.md) point 7): the deletion also deletes the children the parishioner added in the app whom no other visible guardian guards, and the adults they added there who are still in the family, have no sign-in and guard nobody. The row carries those ids too. `sole_guardian` still refuses for every other child. The function locks the family before the contact (migration 0058).

## Consequences

- **Erasure without staff.** A parishioner can erase themselves at once. The data is not recoverable, which the app's confirmation sheet already says.
- **Donor details stay for the retention period,** by law, in the donations they are attached to.
- **An account used anywhere else stays open.** The parishioner deletes each community separately.
- **Later chunks extend the deletion.** A10d3 adds certificate requests and the family members the parishioner added in the app; A3 adds push devices. Each extends this function in its own migration.
- **No new vendor or resource.**

## Alternatives considered

- **Hide now and purge after 720 hours.** Rejected: the owner chose immediate deletion, as Laravel does. The app tells the parishioner the account is gone.
- **Reuse `app.remove_organisation_member`.** Rejected: it removes no contact, and loosening its single-caller pin is wider than this needs.
- **Delete the identity account row.** Rejected: append-only sign-in and operator history refer to it. Clearing its address and name leaves nothing personal.
- **Delete a sole guardian, as Laravel.** Rejected: it would leave a child with no guardian on the parish records.
