# Spec: Contact search by full name

Slug: contact-search-full-name
Status: approved (2026-12-25, Abdus Salam)
Architecture refs: §12.1, §12.2.1

Changes one rule of `docs/specs/2026-10-31-all-contacts-admin.md`: how **Search** matches a name. The rest of that spec stands.

**Short form.** This chunk touches no payments, sign-in, encryption, residency or tenancy. It adds no column, migration, collection, outbound call or billed resource. Children stay out of these lists exactly as before (`is_minor = false`), and no children's data is read.

## Problem

Staff who type "Mary Smith" in All Contacts find nobody. The search compares what they typed with the given name and with the family name, one at a time, and a full name is neither. Laravel found her.

## Scope

In: the name search of All Contacts and of its Deleted list. The pickers that ask the same route for adults get it too: group members and leaders, guardians, invitations, RSVPs and announcement contacts.

Out:

- Email and phone search. They stay exact.
- Words from the middle of a name. "Berg" doesn't find "van der Berg".
- Searching children by name. Their names are encrypted.
- Searches with their own rule: Users & Roles, certifications, event RSVPs, enquiries and donations.

## Behaviour

- One word works as today: it matches the start of the given name or of the family name.
- Two or more words also match the start of "given family" or "family given". "Mary Smith", "Mary Sm", "Smith Mary" and "Smith, Mary" all find Mary Smith.
- A comma ends the family name, with or without a space. "Smith," finds every Smith while the rest is being typed. A term that starts with a comma finds nobody.
- Capital letters and extra spaces don't matter.
- Mary Jones is not found when the parish has Mary Smith and Peter Jones.
- Empty and error states don't change.

## Data

No new column. `given_name` and `family_name` are clear for adults, as the 2026-10-31 spec chose. Nothing is decrypted.

## Rules touched

- Permissions don't change: `people.view` for the list, and the Deleted list's own permission.
- The term is never logged, put in an audit row or repeated in an error.

## Contracts

None. The routes and their bodies don't change.

## Risks

- **A wide match.** `%`, `_` and `\` are escaped, and a term of only commas finds nobody.
- **Low-count inference**, accepted in the 2026-10-31 spec for staff who hold `people.view`. A full name narrows the answer further. The same staff can already page through the whole list.
- **Speed.** A full name is compared row by row. With 5,000 adults it took 13 ms, against 5 ms before. No index is added.

## Laravel parity

| Laravel (`ContactsAdminController`) | Here                                                                 |
| ----------------------------------- | -------------------------------------------------------------------- |
| Full name                           | Kept, with this chunk                                                |
| Any part of a name                  | Changed to the start of a name, in the 2026-10-31 spec               |
| Any part of an email or phone       | Changed to an exact match, in the 2026-10-31 spec: they're encrypted |

## Out-of-band

None. People screens are lane B, which is Adnan's until 30 December 2026. The project owner asked for this fix here.

## Tasks

### Task 1: The name rule

- Files: `modules/core/people/infrastructure/list-persons.ts` and `list-persons.integration.test.ts`; the people route tests in `apps/api` for the term staying out of logs.
- Change: one helper, `nameSearchClause`, used by `listPersons` and `listDeletedPersons`.
- Tests: each line of Behaviour, on both lists; a same-named person in another organisation, in another community, and a child; paging; the term in no audit row, log line or error.
- Settings to weaken once: the escaping, `is_minor = false` in each list, and the family-first match.
- Rollback: revert the merge commit.

### Task 2: Catalogue

- Files: `docs/roadmap.md`, and row B12 in `docs/work-split.md`.
