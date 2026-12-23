# ADR 0044: Guardians and their own children in the app

- Status: accepted (2026-12-21, Abdus Salam)
- Date: 2026-12-20
- Spec: docs/specs/2026-12-20-mobile-family-members.md
- Plan: docs/plans/2026-12-20-mobile-family-members.md
- Amends: [ADR 0017](0017-childrens-data-access.md) points 2 and 3 (the member surface now exists; the View and second factor in its table of amended sections are for the Community Admin, not the guardian) and [ADR 0040](0040-member-self-deletion.md) points 1, 6 and 9 (family members added in the app, and their ids in the audit row)
- Completed by: [ADR 0045](0045-a-parents-second-step.md) (2026-12-22): points 2 to 4 are built, the second step is a passkey, and a child who is 18 is no longer shown to the parent
- Related: [ADR 0039](0039-member-sessions.md) (member sessions), [ADR 0042](0042-certificate-requests.md) (certificate requests)

## Context

ADR 0017 says a child's details are entered by their parent or guardian through member surfaces, and may be read by that guardian. Until those surfaces existed, only a Community Admin could add a child, and no guardian read was built. The installed Parish Hub app has a family screen that lists, adds and removes family members.

A parent often does not want to give a child's full date of birth. The project owner decided on 2026-12-20 that the year of birth is required for a child, and the full date is optional. Core can store only a full date, or nothing.

ADR 0040 refuses to delete the account of a child's only guardian. With parents adding their own children, that would stop most parents from deleting their account in the app, which the app stores require.

## Decision

1. **Entry.** A signed-in parishioner may add a child to their own family in the app. The child is held under the family's household key, like every other child. In the same transaction the parishioner is linked as guardian with the consent, view and manage rights. A parish that wants to give the pickup right does it in Family Records.
2. **Read, with a second step.** A guardian may read their own child's name, relationship, date or year of birth, and gender in the app, after a second step beyond their normal sign-in. The `view` right on the guardian link is required. Nobody else in the family is told that the child is there. The child's email, phone, address, life events, groups and every other field are not shown. Each read writes one audit row with ids only.
3. **Until that step exists, a child is not shown in the app at all,** not even to the guardian who added them. The installed app has no screen for a second step. The step, the read and the removal below ship together with an app release (roadmap row A10d3e), and that chunk's spec chooses the step.
4. **Removal, with the read.** A guardian with the `view` right may remove their own child in the app, whoever added the child. It is the staff Delete: hidden for 720 hours, restorable by a Community Admin, then erased. A second guardian does not block it. It ships with the read, because a parent has to see which child they remove.
5. **Year of birth.** A child may be held with a year of birth and no date (`age_basis` `birth_year`). A year is never turned into a made-up date. A child known by year counts as under 18 until the end of the year they turn 18. A year alone is stored only for a child.
6. **Who is a child.** A date or a year decides. With neither, the person is an adult only when the parishioner says so, by the relationship (Spouse, Parent, Grandparent) or by answering No to "Is this person under 18?", a question the app asks with no answer chosen in advance. The installed app does not ask it yet: the server accepts the answer now, and the question comes with the next app release (A10d3e). An answer never overrides a date or a year that says child, and Yes with an adult's date is refused. In every other case the add is refused and the year is asked for.
7. **Delete my account.** The deletion also deletes each child the parishioner added in the app whom they still guard and whom no other visible guardian guards, and each adult they added in the app who is still in their family, has no sign-in and guards nobody. `sole_guardian` still refuses for any other child. `app.persons.added_by_person_id` records who added whom. The audit row carries the ids of the family members deleted, and still nothing but ids. The function locks the family before the parishioner, the order every other path uses.
8. **Adults of a family** see each other's name and relationship in the app, and no other field.
9. **Unchanged.** Other staff see that a family has a child and nothing about the child. Operators never read a minor's details. Children never sign in.

## Consequences

- A Community Admin is no longer the only person who can put a child on the parish's records. A Community Admin sees such a child as "Child n" in Family Records. Other staff see only the number of children.
- A parent who adds a child in the installed app does not see them afterwards, and may add the child twice. A Community Admin sees both in Family Records.
- An adult who is a child's guardian cannot be removed in the app, and the answer is a refusal (409) that names no child. Because other adults can be removed, another adult in the family can work out from it that this person is a guardian, and so that a child exists, but nothing else about the child. The project owner accepted on 2026-12-21 that the refusal can suggest a guardian. ADR 0017 point 7 accepts the same for staff. Point 2 above is read with this exception.
- Delete my account erases at once everything held on the family members it deletes, records staff entered included, such as a child's baptism. There is no 720-hour wait. A person staff have hidden is erased too, a child or an adult.
- An adult the parishioner added and later removed from the family is not deleted with the account. Their contact stays with the parish.
- Once the removal ships, a parent can hide a child's record that staff created, sacramental history included. The parish has 30 days to restore it.
- The other parent will see the child only after a Community Admin links them as guardian. The app has no way to invite them.
- Core still has no step that turns a child into an adult at 18, for a date or a year.
- After a family has a child, all its certificate requests are treated as a child's (ADR 0042).
- No new vendor, AWS service or billed resource.

## Alternatives considered

- **Require a full date of birth.** Rejected by the project owner: the year is enough.
- **Store 1 January for a year.** Rejected: it is false, it would show in birthday lists, and nobody could tell it from a real date.
- **Store a child with no date as "unknown age".** Rejected for the app: the project owner requires the year.
- **Show a guardian their children with the normal sign-in alone.** Rejected by the project owner on 2026-12-21: a phone left unlocked would show a child's details.
- **Show children to every adult in the family, as Laravel.** Rejected: rule 4 names the guardian. A separated or estranged adult can still be in the same family record.
- **Removing a child only takes them out of the family.** Rejected: a child is always held under a family's key, so a child cannot be outside a family.
- **Keep `sole_guardian` for children added in the app.** Rejected: a parent could not delete their account without contacting the parish.
