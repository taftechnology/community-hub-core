# ADR 0017: Children's data access

- Status: accepted (2026-11-04, Abdus Salam)
- Date: 2026-11-04
- Spec: `docs/specs/2026-11-04-owner-decisions.md`
- Implemented: 2026-11-28 by `Children's data access` (spec `docs/specs/2026-11-28-childrens-data-access.md`, plan `docs/plans/2026-11-28-childrens-data-access.md`)
- Point 3's guardian read is built, since 2026-12-22: the app lists a guardian's own children after a passkey, through its own opener ([ADR 0045](0045-a-parents-second-step.md))
- Amends: architecture §7.6 (check-in polling example), §11.1, §11.3, §11.4, §12.3, and the safeguarding feature scope in §8.1

## Context

Family Records and Life events on `main` let any caller with `people.restricted.read` read minors' details. Platform support access can read tenant data under a grant or break-glass. Architecture §12.3 still described check-in and check-out. The owner decided on 2026-11-04 that check-in is not built and that minor visibility is much narrower.

## Decision

1. **No check-in.** Core does not build check-in, check-out, pickup codes, or a kiosk.
2. **Guardian entry.** A child's details are entered by their parent or guardian through member surfaces (portal / Parish Hub).
   - Status note (O2, project owner, 2026-11-28): member surfaces do not exist yet. Until they ship, the admin's Add minor is allowed to a `community_admin` only. Guardian self-entry ships with the member portal / Parish Hub.
   - Status note (2026-12-21, project owner): guardian self-entry ships in the Parish Hub app ([ADR 0044](0044-guardians-in-the-app.md) point 1). A child may be added with a year of birth and no full date. The admin's Add minor is unchanged.
3. **Who may read a minor's details.** Only the child's guardian (`guardian_of(person)`) and a user holding the `community_admin` role. No other staff role or permission (including `people.restricted.read`) grants access to a minor's details.
   - Status note (2026-11-29, project owner): only an `org_owner`, an `org_admin`, or a `community_admin` in that community may grant `community_admin` or invite someone to it. The existing permission checks still apply. A custom role that holds every permission is not enough. Owners and admins may still grant it to themselves, and every grant is audited. The rule is checked again when an invitation is accepted.
   - Status note (O4, project owner, 2026-11-28): this chunk ships the Community Admin part only. A child's fields are removed from `readPersonForActor` and every other reader, so there is no guardian read path until the member-portal chunk builds one against this point. That also closes the path on `main` where a guardian holding `people.view` reached a child through `POST /v1/people/read`. It is narrower than this point allows, never wider. `org_owner` and `org_admin` read a child's details only in a community where they also hold `community_admin`; bootstrap grants that role in the first community. `people.restricted.read` now means adults only.
   - Status note (2026-12-21, project owner): a guardian reads their own child in the app only after a second step beyond the normal sign-in ([ADR 0044](0044-guardians-in-the-app.md) points 2 and 3). The app has no such step yet, so there is still no guardian read path. It ships with roadmap row A10d3e.
4. **Support and break-glass.** Support operators never read a minor's details, even under a time-boxed support grant or break-glass. This narrows the support-operator case in [ADR 0009](docs/adr/0009-personal-data-on-aws.md); architecture §7.3 states it by reference.
   - Exception (project owner, ADR 0032): the text of a support request a community's staff sent to Community Hub support, which a `platform_support` or `platform_admin` operator reads only by opening that request, and from which they remove any child's details found. Nothing else about a minor is shown, and grants and break-glass are unchanged.
5. **Community Admin UX.** For `community_admin`, each field is hidden by default. The admin reveals one field at a time with a View control. Every View requires a fresh second-factor check. Every View writes an audit event with target ids only (no field values).
6. **Second factor (refined later on 2026-11-04).** Every user of the admin app must set up a second factor — an authenticator app (for example Google Authenticator), a passkey, or a code sent by email — during sign-up before they can use the admin. Users who already exist or arrive through the Laravel import must set one up at their next sign-in before they can continue. The fresh check before a Community Admin views a child's field uses whichever second factor that admin has enrolled.
   - Status note: Refined by [ADR 0022](docs/adr/0022-second-factor-for-staff.md) (2026-11-26): email code is not a second factor; the fresh check uses an authenticator app or a user-verified passkey, never a backup code.
7. **Other staff and child presence (refined later on 2026-11-04).** Staff other than the child's guardian and `community_admin` may see that a household has a child, but no information about the child: no name, no date of birth, and no other field.
   - Status note (O3, project owner, 2026-11-28): a family's label is an adult-level field and must not carry a child's given name. In a family that has a child (a hidden child counts), only a `community_admin` may rename it. The server refuses a label that contains a child's given name as a whole word (NFKC, accents folded, given names only, a name shared with an adult member of the family skipped) with `422 label_contains_child_name`, on rename, on add-minor and on a direct create. Both family forms say "Use the family name. Don't include a child's name." Nicknames and other free-text forms of a child's name are a residual the check cannot see.
   - Status note (2026-11-29, project owner, after the pull request's second review): only a Community Admin deletes an adult who is a guardian of a child under 18. Anyone else who holds `people.delete` gets an empty 403, whether or not the adult is the only guardian. That answer comes before the user-link, invitation and sole-guardian answers, because "only guardian" would tell them that an adult guards a child. The denial row names the adult and never a child. The project owner accepts one residual: a refused delete, or a refused move of an adult (a `409` from `adult_cannot_move_with_links`, sent to staff who hold `people.manage` and `people.restricted.read` and are not a Community Admin), can show that an adult is a guardian, but not whose.
8. **Known gap.** Until this chunk ships, `main` remains broader than this rule (for example Family Records and Life events). No client data may be imported until the gap closes.
   - Status note (2026-11-28): the gap is closed by `Children's data access`. See the implementation note below.

   - Status note (2026-12-27, project owner): photos are allowed on an adult's and a family's life events, never on a child's. Whoever adds one confirms that no child can be seen in it, on both kinds of event. A child's event refuses a photo in the service and in the database, and a caller who is not a Community Admin gets the same answer for a child's event as for one that does not exist. Photos of children wait for the recorded media consent of architecture §12.3 point 4 (spec `docs/specs/2026-12-26-life-event-photos.md`).

## Implementation note (2026-11-28)

`Children's data access` implements points 3, 5 and 7 as follows (decisions D1 to D6 of its spec).

- **Who views.** A Community Admin only: the `community_admin` role in that community, checked before the check is used up and again before the value is read. `org_owner`, `org_admin`, `safeguarding_officer` and custom roles holding `people.restricted.read` do not. Everyone else who can see a household sees a child count only, and no id, label, name, date of birth, email, phone, guardian link, group membership or life event of a child.
- **The View.** Each field has its own View (the name too, and each life-event field). Each View needs a fresh second-factor check and uses it up, so the next View needs a new check. A backup-code (recovery) session never views. A refusal before the check (entitlement, role, unknown child) never uses the check up. A correct check gives back its attempt, so only refused codes count ([ADR 0022](docs/adr/0022-second-factor-for-staff.md) point 2). The answer carries `Cache-Control: no-store`.
- **Audit.** One ids-only row per View, action `people.minor.field_viewed`, with the purpose `people.minor_view.<field>`. A refused View writes a denial row.
- **Entitlement.** The View routes answer the shared empty 403 when `people.households` is off, as every household route does.
- **Writes about a child.** Add minor, guardian link and unlink, life-event create and update, and the rename of a family with a child need `community_admin`. A child's id answers as a missing person to a caller who guesses it, on every route.
- **The admin.** The capabilities answer carries `roles.communityAdmin`, and the admin uses it to show the Minors tab, Add minor, the rename control and the child rows.

## Status note (2026-12-19): child edit, move, delete and restore

Recorded for `Family Records: children` (spec `docs/specs/2026-12-19-family-records-children.md`). Both points were approved: O1 by Abdus (§12 privacy) and O2 by the project owner, on 2026-12-19.

- **Move (O1).** Moving a child to another family in the same community opens the child's sealed fields and life events inside the service, so they can be re-sealed under the new family's key. It also opens the child's given name for the family-label check. No fresh second factor is asked beyond the `community_admin` role. The email and phone blind indexes are recomputed under the new family's key, and the whole move is one transaction. Nothing is shown, logged or returned, and only ids are audited. Architecture §12.3 point 6 names these openers.
- **Edit (O2).** The edit form is never prefilled. A field left blank keeps its value, and only the explicit Clear checkbox removes email, phone, gender or address. Names and date of birth cannot be cleared. Edit needs no fresh second factor, because a write shows nothing.
- **Hidden child (O2).** A child deleted in the last 720 hours is visible, and restorable, only to a `community_admin` in that community. Until the purge, a hidden child still counts for the family-delete guard, the sole-guardian rule and the family-label check (`label_contains_child_name`), so a restore is always safe.

## Status note (2026-12-24): life event title, and family events

Recorded for `Life events: Laravel parity` (spec `docs/specs/2026-12-23-life-events-parity.md`).

- **Title View.** A child's life event has a title. It is one more hidden field with its own View (purpose `people.minor_view.life_event_title`). An event saved before titles answers that View with null. The move's re-seal includes the title.
- **Family events.** An event that belongs to the family and has no person is not a child's event. Holders of `people.restricted.read` read it, and the form warns not to record a child's details there; the warning is the only control on what is typed. The family list's life event count includes family and adults' events and never a child's.
- **Delete and restore.** A child's event is deleted, listed as deleted and restored by a `community_admin` only, with no fresh second factor, because a write shows nothing. A hidden child's event has no View.

## Consequences

- Family Records and Life events must change: they cannot treat `people.restricted.read` as sufficient to show minors to non-guardian staff.
- `people.restricted.read` no longer reveals a minor's details to roles that are not the guardian or `community_admin` under the View rules above.
- Support grant and break-glass flows must exclude minors' details from scope and from implementation.
- A **Two-factor for staff** chunk (sensitive, authentication) must ship before or with the children's data access chunk so every admin user completes mandatory second-factor enrolment at sign-up (or at next sign-in for existing and imported users) and Community Admin View can verify it.
- Audit must record one event per View with ids only.
- Architecture §10.2 example entitlement `safeguarding.checkin` should not be read as a commitment to ship check-in.
- Compliance text that mentioned check-in controls is updated to match (architecture §21).

## Alternatives considered

- **Keep check-in.** Rejected: owner decision 2026-11-04; Laravel had no check-in and core will not add it.
- **Let `people.restricted.read` see minors for safeguarding or staff roles.** Rejected: only guardian and `community_admin` (with per-field View) may see minors' details.
- **Let break-glass or support grants read minors for emergencies.** Rejected: support operators never read minors' details, even under grant or break-glass.

## Architecture sections amended

Status note (2026-12-21): in the "§11.3 Roles" row, the View and the per-field fresh second factor are the Community Admin's. The guardian's own read follows [ADR 0044](0044-guardians-in-the-app.md) point 2.

| Section                       | Change                                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------- |
| §7.6 Live screens poll        | Remove check-in as an example; live attendance and dashboards may still poll                      |
| §8.1 `safeguarding/`          | Incidents and messaging rules only; no check-in/out                                               |
| §11.1 Identity                | Mandatory second factor at admin sign-up; existing and imported users at next sign-in             |
| §11.3 / §12.3                 | Other staff may see child presence in a household only, with no child fields                      |
| §11.3 Roles                   | Minor visibility limited to guardian and `community_admin` with View + second factor              |
| §11.4 Platform support access | Grants and break-glass exclude minors' details                                                    |
| §12.3 Children product rules  | Replace check-in rule with guardian entry and Community Admin View rules                          |
| §12.2 / §12.4                 | Align adult/minor read rules with this ADR where they mention `people.restricted.read` for minors |
