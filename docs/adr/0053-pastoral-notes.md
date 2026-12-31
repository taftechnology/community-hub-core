# ADR 0053: Who reads pastoral notes, and how they are kept

- Status: accepted (2026-12-30, Abdus Salam)
- Date: 2026-12-30
- Spec: docs/specs/2026-12-30-pastoral-notes.md
- Plan: docs/plans/2026-12-30-pastoral-notes.md
- Amends: [ADR 0020](0020-contact-deletion-definer-purge.md), [ADR 0021](0021-family-deletion-household-key-purge.md) and [ADR 0040](0040-member-self-deletion.md) (what an erasure removes)
- Related: [ADR 0017](0017-childrens-data-access.md), [ADR 0034](0034-admin-sessions.md), architecture §12.1 and §12.4

## Context

Parish staff write notes about illness, grief, marriage and need. The old site keeps one text on each family, open to everyone with Family Records access. Core has no field like it: free text by staff, about a named person, that can hold health information.

## Decision

1. **A permission of its own, `people.pastoral_notes`.** `people.restricted.read` does not open them. The owner, organisation admin and Community Admin hold it, and a custom role can.
2. **Class `restricted`.** A family's note is encrypted under the household key, an adult's under the community key.
3. **No notes on children,** and staff confirm on each save that a note holds no child's details. So the stricter rules of ADR 0017 are not weakened by a text box beside them. This is the control already used for Records' documents and for life event photos. AGENTS §1 rule 4 stands unchanged: a child's detail in a note is a mistake to remove, not a permitted use.
4. **Read on request.** No other answer carries a note, a count or a hint that one exists. Each opening is audited with ids only. A backup-code session is refused.
5. **No operator reads them,** in an admin session or under a grant.
6. **They are erased with their family or contact,** by staff deletion after 720 hours and at once when a person closes their account. Nothing outlives the contact, unlike a volunteer's check (ADR 0051).
7. **No retention period.** Staff delete a note when it is no longer needed.

## Consequences

- Three `SECURITY DEFINER` functions change in one migration.
- A hidden contact who isn't erased yet, because of a sign-in account, an open invitation or being a child's only guardian (ADR 0020), keeps its notes for as long. Nobody can read them meanwhile.
- The product can't tell whether a note names a child. The confirmation and the help text are the control.
- If a person asks to see what is written about them, the parish answers it. The product has no screen for that.

## Alternatives considered

- **Reuse `people.restricted.read`.** Rejected: the safeguarding officer and others hold it to see birth dates and family names.
- **A fresh second factor for each opening,** as for a child's details. Rejected: staff already sign in with a second factor, and a priest would open these all day.
- **One text, overwritten, as the old site.** Rejected: a save can lose another person's words, and nobody can see who wrote what.
