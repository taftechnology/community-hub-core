# ADR 0035: A child's form submission is sealed under its own key

- Status: accepted (2026-12-15, Abdus Salam)
- Date: 2026-12-15
- Spec: docs/specs/2026-12-15-forms-enquiries.md
- Plan: docs/plans/2026-12-15-forms-enquiries.md
- Related: ADR 0005 (field envelope), ADR 0017 (children's data access), ADR 0020 (contact deletion), ADR 0021 (family deletion), ADR 0032 (support request text)
- Amends: AGENTS.md section 1 rule 4 (one sentence); architecture 12.1, 12.3, 12.4
- See also: [ADR 0054](0054-automatic-deletion.md) (point 5: the 24-month job is the hourly timer); [ADR 0056](0056-deleted-lists.md) (a deleted form keeps its submissions, a child's still sealed, for 720 hours; production backups are kept for 30 days)

The spec named this ADR 0034. That number was taken by ADR 0034 (admin sessions) on `main` before this chunk merged, so it is 0035.

## Context

AGENTS.md rule 4 holds a minor's confidential columns under the household key. A public form submission about a child has no person record and no household: the visitor is a stranger, and the product creates no contact for a child (project owner, 2026-12-06). ADR 0021 forbids erasing a household that has a minor, so the household key cannot be the erasure mechanism for a submission. Free text may also hold a child's name, health or other details.

## Decision

1. A submission is a child's submission when the visitor says it is about someone under 18, or a date of birth field shows under 18. The server decides and a failure is closed.
2. A child's submission is sealed as one object under a key made for that submission alone. The key is generated in the submit transaction, wrapped under the community wrap key with AES-256-GCM (`generateAndWrap`, wrap kind `submission`, bound to the submission id, key id and parent key id), and stored as a blob in `app.form_submission_keys`. No KMS data-key call is made for it. The 32-byte root exists in memory only inside the wrap call and is zeroed.
3. Who reads. Only a user holding the `community_admin` role in that community, one field at a time, with a fresh second factor for each field, and one audit row per field (ids only). Staff with `enquiries.view` see the form name, the date, the reference and "Child's submission". No other staff role, no operator, no support grant and no break-glass reads it. Attachments, when they exist, follow the same rule.
4. Never exported, printed, emailed, logged, put in a count other than a row count, shown on the Dashboard, matched to a contact, indexed or searched. No confirmation email is sent for it.
5. Erasure. Deleting the submission deletes its key row in the same statement set (foreign key `on delete cascade`). After commit the sealed blob cannot be opened by anyone. Database backups hold the wrapped key until they expire, as they hold every deleted row. The 24-month retention job, when it ships, deletes the submission the same way.
6. How this fits rule 4. Rule 4 protects a person's columns with the household key because a child belongs to a household. A form submission about a child belongs to no household and creates no person, so the household key is unavailable. The submission key is the equivalent: a key scoped to the smallest unit that exists, destroyed with that unit. Rule 4 gains: "A minor's details in a public form submission are held under that submission's own key and read only by a Community Admin (ADR 0035)."
7. Residency is unchanged: stored and processed in ap-southeast-2.

## Consequences

- A new wrap kind in packages/crypto, two people functions, one table (`app.form_submission_keys`), migration `0045_forms`.
- A Community Admin who is also the only person who can open a child's submission is a single point of failure for reading it; deletion remains available to `enquiries.view` holders.
- The wrapped key is protected by the community wrap key: whoever can open the community key can open a child's submission. The per-submission key makes erasure and scoping exact, not the cryptographic strength greater.
- One KMS Decrypt per request to open the community key, through a session that opens it once.
- Residuals the server cannot detect. Each is stored as an adult's submission under the community key, with the adult rules. They stay as risks, named here so nobody reads the rule as a promise:
  - a date of birth field wrongly marked "other" by whoever built the form, so its date is never read as an age;
  - a child's details typed as free text by a visitor who answered No to "Is this about someone under 18?";
  - a child's age typed as a number in a repeater row, which is not a date of birth (seen in the browser check).

## Alternatives

- Seal under the community key with the same access rules: simpler, weaker erasure (the blob is erased only by deleting the row).
- Refuse submissions about children: simplest, changes the project owner's 2026-12-06 decision.
- Create a household per submission: collides with ADR 0021 (a household with a minor is never purged) and invents a family that does not exist.
