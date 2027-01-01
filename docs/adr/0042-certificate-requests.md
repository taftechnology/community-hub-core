# ADR 0042: Certificate requests about a child

- Status: accepted (2026-12-19, Abdus Salam)
- Date: 2026-12-19
- Spec: docs/specs/2026-12-19-certifications.md
- Plan: docs/plans/2026-12-19-certifications.md
- Amends: `AGENTS.md` §1 rule 4 and architecture §12.3 (one new sentence each)
- Related: [ADR 0017](0017-childrens-data-access.md). This ADR applies its per-field View to certificate requests; ADR 0017 itself is unchanged
- Precedent: [ADR 0035](0035-child-form-submissions.md) (a child's form submission under its own key)
- See also: [ADR 0054](0054-automatic-deletion.md) (a request is deleted, with its key and PDF, 24 months after it was closed)

## Context

A parishioner asks the parish for a certificate through the app: a baptismal certificate, a confirmation certificate, a sponsorship letter. Very often the certificate is for their child, for a school enrolment. The installed app sends only a name (`person`) and a free-text purpose. It sends no date of birth and no link to a family member.

Rule 4 says a minor's details are visible only to their guardian and the Community Admin. Laravel shows the name and purpose to every staff member with Family Records access, and serves the issued PDF from a public URL.

A certificate request belongs to no household in the way a person does: the name may be anyone's, typed by hand. The household key is unavailable for a name that matches nobody. ADR 0035 met the same problem for public form submissions with a key made for that one submission.

## Decision

1. **The server decides whether a request is a child's, and a failure is closed.** A request is an adult's only when the requester is not a minor, the name matches, after normalising, the requester's own name or that of another adult in the requester's family (`deleted_at` null, `is_minor` false), and the requester's family has no child (a count on the clear `is_minor` column; no name is read). When the family has a child, every request from it is a child's request: the server never compares a name with a child's, so no child's name is decrypted to decide, and a father and son of the same name cannot be confused. Every other request is a child's, including a name nobody recognises. The decision is stored as a clear flag and never changes.
2. **A child's request is sealed under its own key.** The person and purpose are one sealed object under a key generated in the insert transaction, wrapped under the community wrap key exactly as ADR 0035 point 2 (wrap kind `submission`, bound to the request id, key id and parent key id), and stored in `app.certificate_request_keys`. The document type is sealed with them: a type next to a family that has a child says what that child received. The requester, the status, the dates and the delivery method stay under the community key or clear, as for an adult's request, and the list marks the row "Child's request": §12.3 rule 6 lets other staff see that a family has a child. Every request, adult or child, is a religious record and `restricted` (§12.1): each staff read of an adult's details, and each list, is audited.
3. **Who reads a child's request.** Its requester reads it in full in the app history: they wrote the type, the name and the purpose themselves. The server does not check a guardian link for this: the requester reads back only the words they wrote. A user holding the `community_admin` role in that community reads the document type, the person and the purpose one field at a time, each with a fresh second factor and one ids-only audit row, as ADR 0017's per-field View. Staff holding `certifications.manage` see the reference, the requester, the status and the dates, and "Child's request"; they change the status, attach the PDF and delete the request. No other staff role, no operator, no support grant and no break-glass reads the document type, the person, the purpose or the PDF.
4. **The issued PDF.** Every certificate PDF is held in the private bucket and never copied to the public bucket. The requester gets a presigned link valid 15 minutes; staff get one valid 5 minutes. A child's PDF opens for staff only to a Community Admin with a fresh second factor, with one audit row.
5. **Never** exported, emailed, logged, indexed, searched in SQL, shown on the Dashboard, or put in a count other than a row count.
6. **Erasure.** Cancelling, staff deletion, self-deletion (ADR 0040) and the contact purge (ADR 0020) delete the request and its key (`ON DELETE CASCADE`), mark its PDF discarded, and run the files sweep for that community after commit, which deletes the object. The family purge (ADR 0021) deletes no contact and does not touch requests. After commit the sealed object cannot be opened. Backups hold the wrapped key until they expire, as they hold every deleted row.
7. **Rule 4 gains:** "A certificate request the server cannot show is an adult's is held under that request's own key and read only by the requester who wrote it and a Community Admin ([ADR 0042](docs/adr/0042-certificate-requests.md))."
8. Residency is unchanged: stored and processed in ap-southeast-2; the presigned link is the signed-in user opening their own data (rule 1).

## Consequences

- A child's name and the reason for the request are no longer seen by every staff member. A parish whose certificate clerk is not a Community Admin needs one to read a child's request, or asks the parent.
- An adult whose name is outside the family, whose name differs from the one on the contact, or whose family has a child, is treated as a child. A parent's own marriage certificate then needs a Community Admin to read the details; staff still see the request and work it. The Community Admin reads it; nothing else is lost.
- Family members in the app (A10d3b) will let parents pick a family member; the decision then matches more names, and it stays fail-closed.
- Accepted residuals (project owner, 2026-12-20). The purpose an adult types on their own request is the adult's data, even when it mentions a child, as free text an adult writes is elsewhere (forms, enquiries); staff holding `certifications.manage` read it on the request sheet, audited. A name is typed text, so a child outside the family who has exactly the requester's name, or an adult family member's, is treated as that adult. The family is read in the request's transaction, so a child added to the family at the same moment may be missed; the decision stands on the family as it was recorded when the request was made.
- No new vendor, AWS service or billed resource.

## Alternatives considered

- **All requests under the community key, readable by `certifications.manage`.** Rejected: a child's name and sacramental details would reach every clerk, against rule 4.
- **All requests sealed as a child's.** Rejected: every adult's marriage certificate would need a Community Admin and a second factor for no reason.
- **Seal under the matched child's household key.** Rejected for now: a name that matches nobody has no household, so the per-request key is needed anyway, and two schemes for one table is more to get wrong.
- **Public PDFs, as Laravel.** Rejected by the project owner on 2026-12-19.
