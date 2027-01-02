# ADR 0057: Statements for all donors

Status: accepted (2027-01-02, Abdus Salam)
Date: 2027-01-02
Spec: `docs/specs/2027-01-02-statements-for-all-donors.md`
Extends: ADR 0055 (point 6), ADR 0047 (point 6)

## Context

Parishes send every donor a statement after 30 June. ADR 0055 made one for a single donor, which isn't stored. Sending hundreds needs a queue, a record of who got one, and a place in the daily email limit.

## Decision

1. **That a statement was sent is stored. Its text isn't.** The record is the donor, the year, the day, the total and the ids of the gifts on it, so that a gift linked later isn't stated to somebody else unnoticed. The statement is made when it is sent or printed, from the gifts as they are then.
2. **A donor is a linked contact, or an address whose gifts aren't linked.** A donor without a contact is recorded by one of their gifts, so no address and no index of it is copied.
3. **Nothing is sent a second time unless staff ask.** That counts for a gift as well: one that is on a statement to somebody else, sent or uncertain, goes to nobody else by itself. A statement is marked as being sent before the email leaves. After a crash or a timeout it is shown as uncertain, and staff decide. A new one after the total changed is their choice too, and so is stating a gift that was on somebody else's statement.
4. **It isn't a broadcast, but it waits like one.** Unsubscribing doesn't stop it. Half of the day's limit stays free for sign-in codes and receipts.
5. **The list needs `giving.manage` and `people.view`,** because it names contacts.

## Consequences

- Three more tables and one more timer in the service.
- The total in an old email can differ from the total today. The screen shows that.
- Erasing a contact removes the record that they were sent a statement. The record of one sent to an address, before a gift was linked, belongs to the gift and stays with it. It holds no name and no address.
- So a gift that was on a contact's statement, was then linked to somebody else, and whose first contact is erased, no longer counts as stated. Its new donor can get it on theirs without being asked about. Keeping a marker would keep a trace of the erased contact's statement.

## Alternatives rejected

- **A broadcast with a personal part.** Broadcasts skip people who unsubscribed and reach only contacts, and their text is the same for all.
- **Storing each statement.** Another copy of names and gifts to protect and delete, for something that can be made again.
- **A file with all statements.** One download with every donor's giving is the easiest thing to lose.
