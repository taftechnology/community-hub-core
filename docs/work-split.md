# Work split

Status: approved when the project owner merges PR 101
Companion to [`roadmap.md`](roadmap.md) (what is left) and [`AGENTS.md`](../AGENTS.md) §2 (how each chunk is checked)

Three people build in parallel. Each owns a lane. You take rows only from your own lane, in the order you choose (the order below is the suggested one). You write, check and merge your own chunks without waiting for anyone else. Nobody needs to ask "who takes this row?": the answer is here.

**Day one comes first.** Rows marked **Day one** are what the first parish needs to start fresh on core (project owner, 2026-12-06). Build your lane's day-one rows before its other rows.

To move a row to a different lane, open a pull request that edits this file, and agree it with the other lane's owner first.

---

## The three lanes

| Lane                         | Owner                                     | Covers                                                                                                                                 |
| ---------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Platform**              | Abdus (project owner), with his assistant | AWS and anything billed, the ops console, money (GivingJar, Giving, Membership, Commerce), mobile, milestone staging proofs            |
| **B. People and engagement** | Adnan                                     | Contacts, Family Records, the account menu, sign-in follow-ups, Engagement admin, Forms, and the non-money Phase 3 modules             |
| **C. Website**               | Shihab                                    | Everything the public website reads or embeds: the Jellycube contract, the Public Content API, website collections, and all of Phase 4 |

Lane B and lane C need no AWS apply, no staging run and no merge from Abdus. Lane A creates every new AWS resource that the other lanes use later, so lane A builds those early (rows A1 and A2).

---

## Lane A — Platform (Abdus)

| #   | Chunk (roadmap rows grouped)                                                                                                                                                                     | Sensitive                   | Notes                                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| A1  | **Day one.** **Staging proof harness**: Playwright against the staging hostname                                                                                                                  | no                          | Makes milestone proofs fast (AGENTS.md §6). The first proof covers what has merged since `people-and-2fa-proof`. |
| A2  | **Day one.** **Media storage + Bulletins**: private S3 storage in Sydney, encrypted, cost named in the spec; Bulletins CRUD with PDF upload                                                      | yes (encryption, residency) | **Done.** Unblocks B6 photos, B10 documents and C3 Gallery/Media.                                                |
| A3  | **Day one.** **Broadcast Messages + Announcement email and push**: production SES, the send queue, the push provider, and the email and push switches on bulletins, notices, events and articles | yes (residency)             | SMS not built.                                                                                                   |
| A4  | **Day one.** **Operators and operator audit view**                                                                                                                                               | yes (authentication)        | Ops console §2                                                                                                   |
| A5  | **Day one.** **Communities and first admin + Modules per community**                                                                                                                             | yes (tenancy, billing)      | Ops console §1, §4                                                                                               |
| A6  | **Day one.** **Plan prices and setup fee, price changes and special pricing per client**                                                                                                         | yes (billing)               | Ops console §3                                                                                                   |
| A7  | **Day one.** **Support access: admin sessions**                                                                                                                                                  | yes                         | Ops console §5 Day one needs admin sessions; break-glass may follow.                                             |
| A8  | **Restore one community**                                                                                                                                                                        | yes                         | Ops console §7                                                                                                   |
| A9  | **Usage views**                                                                                                                                                                                  | yes (residency)             | Ops console §9; Q17 is decided in its spec                                                                       |
| A10 | **Day one.** **Community Info + Mobile home CMS + Parish Hub + Mobile app listings**                                                                                                             | no                          | Phase 2 mobile row and ops console §8                                                                            |
| A11 | **Day one.** **GivingJar capabilities** (in the GivingJar repo), then **Giving + Receipt wording**                                                                                               | yes (payments)              | Giving unblocks paid RSVP in B8 and `giving.donate` in C5. Day one needs GivingJar, Giving and receipt wording.  |
| A12 | **Membership**, then **Commerce**                                                                                                                                                                | yes (payments)              |                                                                                                                  |
| —   | **Milestone staging proofs**                                                                                                                                                                     | —                           | About every 8 to 10 merged chunks, across all three lanes (AGENTS.md §6).                                        |

## Lane B — People and engagement (Adnan)

| #   | Chunk (roadmap rows grouped)                                                          | Sensitive                                     | Notes                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| B1  | **Day one.** **Groups screen + Contact Details parity**                               | yes (encryption)                              |                                                                                                                                                        |
| B2  | **Day one.** **Community memberships endpoint + Tenant session audit**                | yes (authentication)                          | Community switcher, parish name at the bottom of the sidebar, last sign-in on Users & Roles.                                                           |
| B2b | **Day one.** **Users & Roles parity**: edit a role, deactivate or delete a staff user | yes (authentication)                          | Do it soon: staff management is incomplete without it.                                                                                                 |
| B3  | **Day one.** **Profile Settings + Help & Support**                                    | yes (authentication: sign out of all devices) |                                                                                                                                                        |
| B4  | **Set-up code for resets and invitees**                                               | yes (authentication)                          | Amends ADR 0023 D5, so it is an ADR decision for Abdus (§12). Send him the question with the spec draft, and carry on with another row while you wait. |
| B5  | **Day one.** **Family Records: children + Pastoral notes**                            | yes (children's data)                         | Day one needs children; pastoral notes may follow.                                                                                                     |
| B6  | **Life events: Laravel parity**                                                       | yes once photos land (children\'s data)       | Everything except photos can go now. Photos need A2. If A2 is not merged yet, ship the rest and leave photos as a follow-up row.                       |
| B7  | **Day one.** **Notice Board**                                                         | no                                            | Pin, approve and reject.                                                                                                                               |
| B8  | **Day one.** **Events**                                                               | yes once paid                                 | Free RSVP first. Paid RSVP after A11 (Giving) merges. Day one needs free RSVP only.                                                                    |
| B9  | **Day one.** **Forms + Enquiries**                                                    | yes (tenancy: public submit)                  | Public submit route in core. The website embed is C5.                                                                                                  |
| B9b | **Day one.** **Dashboard**                                                            | no                                            | Cards for modules not built yet appear when their rows merge.                                                                                          |
| B10 | **Records, Certifications, Volunteers**                                               | yes (children's data in Certifications)       | Documents need A2.                                                                                                                                     |
| B11 | **Safeguarding**                                                                      | yes                                           | New in core; no check-in.                                                                                                                              |

## Lane C — Website (Shihab)

| #   | Chunk (roadmap rows grouped)                                                                                                                               | Sensitive                                           | Notes                                                                                                                                             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| C1  | **Day one.** **Website host contract freeze** (with Jellycube)                                                                                             | no                                                  | Agreement and contract docs.                                                                                                                      |
| C2  | **Day one.** **Public Content API**                                                                                                                        | yes (tenancy: host-to-community resolution)         | First collection: `engagement.service_times` (Mass Times, already on `main`).                                                                     |
| C3  | **Day one.** **Content**: Blog, Gallery, Team, Media collections                                                                                           | yes (children\'s data in photos, public collection) | Gallery and Media need A2. Blog and Team can go first.                                                                                            |
| C4  | **Day one.** **Jellycube host adapter**                                                                                                                    | yes (authentication: OIDC and role mapping)         | Bulletins, notices and events collections are added as A2, B7 and B8 merge.                                                                       |
| C5  | **Day one.** **Host islands**: `forms.embed`, `engagement.rsvp`, `giving.donate`, then checkout, membership purchase, volunteer application and Contact Us | yes (payments for donate)                           | Each island waits for its row: B9, B8 and A11. Build them in that order. Day one needs `forms.embed`, `engagement.rsvp` and `giving.donate` only. |
| C6  | **Freshness notification**                                                                                                                                 | no                                                  | `website.source.changed.v1`, signed, IDs only.                                                                                                    |
| C7  | **Embedded editor + parish template**                                                                                                                      | no                                                  |                                                                                                                                                   |

---

## Cross-lane waits

Only these rows wait for another lane. Everything else can start now.

| Waiting row                                             | Waits for                     | While waiting                                                                 |
| ------------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------- |
| B6 photos, B10 documents, C3 Gallery and Media          | A2 Media storage (done)       | Open now: A2 has shipped, so photos and documents can start                   |
| B8 paid RSVP                                            | A11 Giving                    | Ship free RSVP first                                                          |
| C5 islands                                              | B9, B8, A11                   | Build `forms.embed` first                                                     |
| C4 collections for bulletins, notices and events        | A2 (done), B7, B8             | Bulletins collection is open now. Wait only for B7 and B8 for the rest.       |
| Email and push switches on B7, B8 and C3                | A3                            | Nothing: ship the screen without them. A3 adds the switches to those screens. |
| C5 checkout, membership purchase, volunteer application | A12, B10                      | Build the other islands first                                                 |
| Any project-owner decision (§12)                        | Abdus, within one working day | Take the next row in your lane                                                |

---

## Working rules for parallel lanes

- **Merging.** Each owner merges their own pull request when AGENTS.md §8 is met: CI green, the independent check recorded, and the second review written for a sensitive chunk. Never merge another lane's pull request unless its owner asks you to.
- **Before you merge,** merge `origin/main` into your branch and run `pnpm gate` again.
- **Migrations.** Drizzle numbers migrations in order (`packages/db/drizzle/NNNN_*.sql`). If another lane merged a migration with the same number first, delete your own migration, its snapshot and its journal entry, merge `origin/main`, and generate yours again. Never edit a migration that is already on `main`.
- **Shared files.** These files are touched by every lane: `docs/roadmap.md` (the snapshot table), the permission catalogues, `module.manifest.ts`, and `apps/admin` navigation. On a conflict, keep both sides. In the roadmap snapshot, the newest merge is "Last shipped".
- **Staging.** No chunk in lane B or C unparks staging. Lane A's milestone proofs cover every lane. Your pull request names the proof that will cover it (AGENTS.md §8).
- **New AWS resources.** Only lane A adds them. If a row in your lane turns out to need one, tell Abdus, and he adds it to his lane. Meanwhile, take another row.
- **Status.** After each merge, post one line in Slack: the pull request link and the row that is now done. No reply is needed.
