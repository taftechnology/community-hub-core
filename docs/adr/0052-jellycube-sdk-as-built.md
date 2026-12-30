# ADR 0052: The website contract follows the Jellycube SDK as built

- Status: proposed
- Date: 2026-12-30
- Spec: docs/specs/2026-12-30-jellycube-sdk-contract.md
- Plan: docs/plans/2026-12-30-jellycube-sdk-contract.md
- Amends: [ADR 0006](0006-website-collections-islands-blocks.md) (sign-in, `mapRoles`, re-rendering, block packs, who designs the lists, managed Git)
- Related: [ADR 0009](0009-personal-data-on-aws.md), [ADR 0025](0025-published-files-on-the-cdn.md), architecture §12.3 and §15

## Context

ADR 0006 described the contract with Jellycube before Jellycube's SDK existed. The SDK is now built and published (`@jellycube/server` and `@jellycube/client`, `1.0.0-alpha.8`). Its idea is the same: core keeps the data, Jellycube shows it, and writes come back to core. The details differ, and code written from §15 as it stands would not run.

Some answers were also missing: how many websites a community has, whose domain it uses, who may publish, and where photos added in the website editor live.

## Decision

1. **The SDK as published is the contract.** Core pins an exact version. `JellycubeHost` in §15.1 is replaced by what the SDK asks for: a handler mounted at `/jellycube`, and signed calls the other way.
2. **Sign-in is a short-lived token, not an OIDC provider.** Core checks its own staff session and answers who the person is. The SDK signs a token that lasts five minutes, for one community and one website. It carries an opaque user id and a role name, never a name or an email. Core does not need to be an OIDC provider for Jellycube.
3. **Roles are a fixed table held in Jellycube.** `org_owner`, `org_admin` and `community_admin` edit and publish. `content_editor` edits and saves, and cannot publish. `staff`, and any role not in the table, cannot open the editor.
4. **One website per community.** Core enforces it. Jellycube does not limit it.
5. **A community can use its own domain,** with or without `www`. Core adds it through the SDK and shows the DNS records. The default address then redirects to it. Every address a website has is saved in `app.public_site_origins` before core confirms the change, so forms, RSVPs and gifts keep working.
6. **Jellycube keeps a read-only copy of each collection** and fills pages from it. Core is not in the path of a page view. `website.source.changed.v1` refreshes the copy within seconds. Nothing is re-rendered or rebuilt.
7. **The template decides the layout.** Core owns the parish template and places the lists and islands in it. In the editor, people change words, pictures, links and site settings. Designing lists by drag and drop is not part of the SDK today. A website keeps the template it was created from.
8. **No block packs.** The SDK has none, and none was planned for launch.
9. **Photos added in the website editor are stored by Jellycube,** not by core, and may be held outside Australia. Core does not ask staff to confirm that no child can be seen in them. The confirmations on event pictures and life event photos stay as they are. AGENTS.md §1 rule 4 still binds everything core serves.
10. **Website updates, the embedded editor and the parish template come before launch.** The first parish needs a public website on day one, and it cannot have one without them.
11. **Jellycube serves the websites from its own service.** This closes the open part of Q13.

## Consequences

- The OIDC provider is no longer needed for the website. It stays on the list for approved add-ons.
- The collection schemas in `packages/contracts` do not change. The adapter turns each item into the flat fields and Markdown text the SDK takes. Lists inside an item, such as an event's gallery, need a decision in the Public Content API's spec.
- A person can put a photo of a child on a parish website, and core will not know. The parish is responsible for it. Jellycube can take a picture down.
- A photo of a person can be personal data. Point 9 is therefore an exception to "personal data is not sent to Jellycube". Jellycube's entry in the subprocessor register must say so before the first real website.
- A change to the parish template reaches new websites only.
- Jellycube starts each host with a limit of 25 websites. It has to be raised before more parishes join.

## Alternatives considered

- **Build Jellycube to match ADR 0006.** Rejected: the SDK already does the same job more simply, and other platforms use it.
- **Use core as an OIDC provider anyway.** The SDK accepts one. Rejected: it's a provider to build and look after for one relying party.
- **Store website photos in core.** Rejected by the website lane's owner: the editor uploads to Jellycube, and a second media store would have to be kept in step.
- **Keep the "no child can be seen" confirmation for website photos.** Rejected by the website lane's owner. It would have to be built into Jellycube's editor for this host only.
