# Spec: Parish content for websites

Slug: public-content-api
Status: draft
Architecture refs: §8.3, §12.1, §12.3, §15.1, §15.4 to §15.7, §22; ADR 0006, ADR 0025, ADR 0052. Work split row C2. **Sensitive: tenancy** (a signed request names the community), and it serves public website collections, so it uses the full spec and plan.

## Problem

Staff already write events, notices, bulletins and Mass times in core. The app shows them. A parish website can't, because nothing gives them to Jellycube. Four earlier specs left that to this chunk.

## Scope

In:

- Four collections that Jellycube can read: `engagement.events`, `engagement.notices`, `engagement.bulletins` and `engagement.service_times`.
- For each: a list, and one item by its address.
- Turning core's items into what the Jellycube SDK takes: flat fields, and Markdown in place of HTML.
- A new package, `adapters/website-jellycube`, and three read routes on the regional service. They are off until an environment has Jellycube's keys.

Out:

- Creating a website, the editor, sign-in, webhooks, theme, and "Edit in Community Hub" links: the adapter chunk (C4).
- Telling Jellycube that something changed: the freshness chunk (C6). **No real website reads these collections before that ships.**
- The page designs: the parish template (C7).
- `giving.campaigns`: with the donate island (C5). Blog, gallery and team: the Content chunk (C3).
- Any change to the admin, the app, or how content is written.

## Behaviour

Nobody sees a change in the admin or the app. This is what a website can show.

### What is listed

By the same rules as the app. The one difference is that the app shows only the 20 newest bulletins, and a website gets up to 500, the most Jellycube shows in one list:

| Collection | Listed                                                                                       | Leaves the list when                                    |
| ---------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Events     | Published, publish time reached, not yet over                                                | Moved to drafts, deleted, or its last day has passed    |
| Notices    | Approved, active, publish date reached, not expired                                          | Back to pending, rejected, inactive, deleted or expired |
| Bulletins  | Published, the newest 500 (over nine years of weekly bulletins). A PDF needs its public copy | Moved to drafts, archived or deleted                    |
| Mass times | One item, when there is any text                                                             | The text is emptied                                     |

"Today" is the community's saved time zone, or `Australia/Sydney` before it has saved one.

One item is judged by the same rule as the list. An item that isn't in the list is answered as not found.

### What each item carries

Every item has a `slug`, which is its address. A value that is empty in core is left out, so the template can hide its place.

**Events** (48 fields; Jellycube allows 50)

| Field                                                      | Type            | Content                                                                                                                                |
| ---------------------------------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `title`                                                    | `text`          | Required                                                                                                                               |
| `eventId`                                                  | `text`          | Required. For the RSVP island                                                                                                          |
| `startDate`                                                | `date`          | Required                                                                                                                               |
| `endDate`                                                  | `date`          | Only when the event ends on another day                                                                                                |
| `startTime`, `endTime`                                     | `text`          | `19:00`, for sorting                                                                                                                   |
| `time`                                                     | `text`          | For reading: `7:00 pm to 9:00 pm`, `7:00 pm`, or `All day`                                                                             |
| `locationType`                                             | `choice`        | `physical`, `online`, `hybrid`                                                                                                         |
| `location`                                                 | `text`          | For reading, on one line: the address, `Online (Zoom)`, or both                                                                        |
| `address`, `city`, `state`, `postcode`                     | `text`          | As in core, on one line. Jellycube refuses a line break in these                                                                       |
| `onlinePlatform`                                           | `text`          | As in core                                                                                                                             |
| `meetingLink`, `ticketsUrl`, `videoUrl`                    | `url`           | `ticketsUrl` is core's `externalTicketingUrl`                                                                                          |
| `capacity`                                                 | `number`        | As in core                                                                                                                             |
| `requireRsvp`                                              | `boolean`       | Shows or hides the RSVP part                                                                                                           |
| `categories`, `tags`                                       | `tags`          | As in core                                                                                                                             |
| `summary`                                                  | `text`          | The first 160 characters of the description, for cards and search results                                                              |
| `image`, `imageAlt`                                        | `image`, `text` | The banner and its description                                                                                                         |
| `gallery1` to `gallery12`, `galleryAlt1` to `galleryAlt12` | `image`, `text` | The gallery, in order. Jellycube has no "list of pictures" field, and this keeps the descriptions and lets the template lay out a grid |
| body                                                       | Markdown        | The description. Line breaks stay                                                                                                      |

**Notices:** `title` (required), `date` (required), `category` and `priority` (`choice`, core's own values), `pinned` (`boolean`), `link` (`url`), `summary`, and the body.

**Bulletins:** `title` (required), `date` (required), `kind` (`choice`: `pdf` or `text`), `pdfUrl` (`url`, a PDF only), `summary` (text bulletins only), the item's publish time, and the body for a text bulletin.

**Mass times:** the slug is always `service-times`. `title` (required) is "Mass Times", and the body is the text.

No item carries an organiser, an author, a view count, an RSVP count, an expiry date or a status.

### Order

Jellycube sorts on the page, so the template sets the order: events by `startDate`, then `startTime`; notices pinned first, then newest; bulletins newest first. Items are sent in core's order too.

### Formatted text

Jellycube prints HTML as plain text, so core's cleaned HTML becomes Markdown, with the SDK's own `htmlToMarkdown`. An event's description is plain text, and is sent the same way. A visitor sees the same words, bold, italics, headings, lists and line breaks as in core. The rules:

- A mark that Markdown would read as formatting is written so that it stays a character. `* not bold *`, `1. Saturday`, `#`, `<b>` and an email address show exactly as typed.
- Where Markdown can't close bold or italics against the next letter, one space is added: **Vigil:**6pm becomes **Vigil:** 6pm.
- An empty bullet point is left out. Otherwise it shows as a stray dash.
- A text over Jellycube's limit of 100,000 characters stops at the last whole paragraph that fits, and a log line names the item's id. Only a text bulletin near core's own limit can reach this.

This was tried before the spec was written, on Jellycube's own renderer with 19,599 random texts made of core's eleven allowed tags. All came out the same, apart from the added spaces. The empty bullet rule came from that trial. The largest text grew by 16%.

### When something is wrong

The rule: **a fault never empties a website.** Jellycube keeps its last copy when core answers an error, and removes items when core answers an empty list or "not found".

| Case                                                              | Answer                            | The website                              |
| ----------------------------------------------------------------- | --------------------------------- | ---------------------------------------- |
| The database or any check fails                                   | Error                             | Keeps its last content                   |
| Unknown community                                                 | Error                             | Keeps its last content                   |
| Community suspended                                               | Error                             | Keeps it. C4 suspends the website itself |
| Billing is read-only                                              | Served as usual                   | Up to date                               |
| The plan no longer has `website.jellycube` or `module.engagement` | Empty list; one item is not found | The items go                             |
| One item can't be turned into valid fields                        | Left out, and its id is logged    | The others show                          |
| Keys not set in this environment                                  | 404 on all three routes           | None                                     |
| No signature, a wrong one, or one older than five minutes         | 401, before any database read     | None                                     |

The existing `checkEntitlement` answers "no" when it fails. Here that would empty a website, so these routes read the plan in a way that reports a failure, as the email senders do (`blockedReason`).

### Scheduled content

- **Bulletins:** the existing timer publishes due ones each minute, so a read doesn't have to. A read changes nothing.
- **Event pictures:** the first read after an event goes live makes the public copies, three events at most, only when the community may write. That is the app's existing step, moved to one place that both use. If copying fails, the event is sent without its pictures.

## Data

No table, column or migration. Nothing is stored or cached by core.

Every value comes from the existing public projections (`toPublicEvents`, `toPublicNotices`, `toPublicBulletins`, `toPublicServiceTimes`). The adapter is given only their output, so it can't reach another column.

## Rules touched

- **Tenancy (§1).** The community id comes from the signed header, after the signature is checked. It is never read from the address or the body. Core finds the organisation from it, and every read runs in that community's own transaction under RLS.
- **Children (§1 rule 4).** No new content. The projections already leave children out, and event pictures still need staff's confirmation. The must-fail tests are repeated on what the routes send.
- **Residency.** Public content only, as ADR 0052 says.
- **Entitlements:** `website.jellycube` and `module.engagement`. No new key, permission or event. No audit row, because these are public reads.
- **Secrets:** the Jellycube key is read from the environment, never logged. Its place in Secrets Manager comes with C4.
- **Logs:** the route's pattern, status and request id, and for a failed read the error's class and code. Never its message, a title, a text or the community id. Only the two cases above, a shortened text and an item left out, name an item, by its id.

## Contracts

**Routes,** all `GET`, on the API hostname only:

| Route                                       | Answers                                      |
| ------------------------------------------- | -------------------------------------------- |
| `/jellycube/collections`                    | The four collections and their fields        |
| `/jellycube/collections/{key}/items`        | One page of items, and where the next starts |
| `/jellycube/collections/{key}/items/{slug}` | One item, or 404                             |

The SDK's handler answers them: it checks the signature, the shape of every item, and sends `no-store`. The gate gains the three patterns by name. Any other path under `/jellycube` stays 404 until the chunk that needs it.

**A page** holds 100 items, or fewer if it would pass 3 MB (Jellycube takes 4 MB). The next page starts after the last item's own place in the order, not at a number, so nothing is skipped when content changes in between. Jellycube reads 20 pages at most, which is about 60 MB. Five hundred ordinary bulletins are far below that. If a community ever passed it, Jellycube would keep its last copy, and the plan tests that size.

**Time.** Jellycube waits 8 seconds. The query for a page must not depend on how many old events or notices exist.

**Package `adapters/website-jellycube`.** It holds the field lists and the mapping. The HTML conversion is the SDK's. It depends on `packages/contracts` and on `@jellycube/server` at exactly `1.0.0-alpha.10`, the first version with a handler that needs no sign-in, and it is the only place that imports the SDK. Modules never import it. `apps/api` gives it the reads.

**New dependency:** `@jellycube/server`, MIT, our own product, with no dependencies of its own. It replaces signature checking and page building that we would otherwise write and keep in step.

**Item schemas** in `packages/contracts` do not change. The adapter checks each item against them before mapping.

**Address of an item.** For now the slug is the item's id, which never changes. Two small functions turn an id into a slug and back, so C4 can change it in one place.

**Labels.** The SDK takes one label per collection for all communities. "Mass Times" is right for `faith-church`, the only pack. A second pack needs an SDK change first.

## Risks

| Risk                                           | What limits it                                                                                                                                                                                        |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One community's content on another's website   | Signed community id, RLS, and a test with two communities on every route                                                                                                                              |
| A fault empties a website                      | Errors are never answered as "empty". A test makes each step fail in turn                                                                                                                             |
| A withdrawn notice stays on a website          | No real website before C6. Jellycube also reads everything again about every six hours                                                                                                                |
| A field that isn't public gets out             | The adapter sees projection output only. A must-fail test on the sent page                                                                                                                            |
| Text that turns into a link, a heading or code | The conversion rules, kept as a test that compares random texts                                                                                                                                       |
| Someone repeats a signed request               | The SDK refuses it within one running copy of the service. With several copies it could be answered twice, with public content only and no write. C4 brings a shared store, because webhooks do write |
| The SDK is an alpha                            | Exact version. An update is its own pull request                                                                                                                                                      |
| Events have room for only two more fields      | Written here. Dropping the separate address parts frees four                                                                                                                                          |

## Laravel parity

| Laravel                                                    | Core                                                                                                      |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Public JSON lists of events, notices and bulletins         | Replaced by the collections. Drafts, unapproved, expired and past items are never sent, as already agreed |
| Public pages for one event, notice or bulletin             | The item route is here. The pages are C7                                                                  |
| Readable page addresses (`/notices/{slug}`)                | **Moved** to C4, where the Notice Board spec put them. Needed before the first real website (below)       |
| "View public page" and "Copy URL"                          | **Moved** to C4: there is no address before there is a website                                            |
| Organiser's name on public events; author label on notices | **Not sent.** A name would need a link to a person and would reach the open web                           |
| A past event keeps its page                                | **Not decided here.** It leaves the collection. C4 and C7 decide what its old address shows               |
| Notices: the latest pinned one comes first                 | **Changed:** several pinned notices are ordered by date, because the time of pinning isn't public         |
| Stock photo when an event has no banner                    | Dropped already (event images, E4)                                                                        |

## Out-of-band

- **Chunk owner approves this spec.** No decision here needs the project owner beyond ADR 0052, which is still proposed. This chunk's code should not merge before it is accepted.
- **For C4, before the first real website:** readable addresses, such as `/events/parish-picnic`. They need a stored address on events and bulletins, so a small migration. Changing them after launch would break shared links.
- **For C6:** an event's pictures are copied after it goes live, so the change message must follow the copy. Emptying the Mass times must send a message too.
- **Changes to the roadmap row,** made when this ships: Mass times is no item when empty, not one empty item, because the website then shows its "nothing yet" text; and no cache or promotion is needed on read.
- No new subprocessor, cost, Terraform or legal step.
