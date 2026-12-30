# Plan: Website contract, matched to the Jellycube SDK

Spec: `docs/specs/2026-12-30-jellycube-sdk-contract.md`
Status: draft

Documents only. No code, test, migration, dependency or setting changes. The work is on the branch `jellycube-integration`; a pull request needs a branch named `docs/2026-12-30-jellycube-sdk-contract`, and the spec and this plan approved.

## Tasks

- [x] **1. Record the decision.** `docs/adr/0052-jellycube-sdk-as-built.md`, status proposed. If `main` takes 0052 first, renumber it here and in every link.
- [x] **2. Architecture.** §15.1 to §15.7, and the lines that repeat them: the revision line, D9, D15, §7.3, §8, §11, §12.3, §21.1, phase 4, Q2, Q3, Q13 and the glossary.
- [x] **3. Rules.** `AGENTS.md` §6, public website: who designs the lists, no block packs, what the change message carries.
- [x] **4. Roadmap and work split.** The website rows, the day-one list, and this chunk's own row.

## Checks

- Prettier on every touched file.
- Every `§` link in `architecture.md` still resolves.
- Only `docs/`, `architecture.md` and `AGENTS.md` changed.

## What comes next

Each is a chunk with its own spec, in this order:

1. Public content for websites: the collections, as the SDK reads them.
2. The adapter: sign-in, one website per community, own domain.
3. Update messages, including the periodic check.
4. The embedded editor and the parish template.
5. Islands: forms, then RSVP, then donate.
6. Blog, gallery, team and media.
