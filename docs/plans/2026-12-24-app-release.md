# Plan: The Parish Hub app release for core (1.3.0)

Spec: docs/specs/2026-12-24-app-release.md
Slug: app-release
Status: draft
Branch: feat/2026-12-24-app-release, the same name in both repositories

The work is in two repositories, so there are two pull requests for this one spec. Tasks 1 to 8 are in the app (`Community-Hub-Mobile-App`). Tasks 9 and 10 are in core. The app's pull request opens first and links the spec by its address in core. Core's opens when the app's is reviewed, so that its record can name it. Each task is one commit with its tests first. No migration.

Nothing in this plan builds for a store, submits, applies or changes a store page. `npm run release` bumps the version and submits by itself, so no agent runs it, and Task 1 makes it ask first.

Tasks 3 to 7 touch different screens and can run two at a time after Task 2, except that 5 and 7 both use the check page, which Task 4 builds.

## Task 1: checks, libraries and build settings

- **Files:** `package.json`, `package-lock.json`, `app.json`, `app.config.js`, `eas.json`, `jest.config.js`, `jest.setup.ts`, `.github/workflows/checks.yml`, `scripts/manage.sh`, `README.md`.
- `jest-expo` and Testing Library. A workflow on pull requests runs lint, types, tests and `expo-doctor`. It has no secret. It generates the Android project with `expo prebuild` and made-up values, for the settings test, and compiles nothing.
- Expo's own packages move to the patch versions SDK 58 expects. `react-native-passkey`, `expo-notifications` and `expo-screen-capture` are added at exact versions.
- `app.config.js` takes the domain and Google's services file from the build's environment, and refuses a `staging` or `production` build without them. It sets Apple's production notification setting for both store-signed profiles. Google's messaging does not start by itself.
- The `staging` profile. The version becomes 1.3.0 in `package.json` and `app.json`.
- `scripts/manage.sh`: `release` asks for the word `release` to be typed before it does anything, and refuses the staging address.
- **Tests:** the config for each profile: the domain, the notification setting, both plugins, the blocked Android permissions still blocked, and a refusal when a value is missing. On the generated Android project: messaging's auto-start is off, and no build file names a Google Analytics library. If a library is found to bring it in, stop and report. No Google services file is tracked by git.
- **Must not break:** the OneSignal extension and its app group, and `withOneSignalNoLocation`.

## Task 2: which system, and a sign-in that has ended

- **Files:** new `src/features/communities/system.ts`, `src/types/mobileAppSettings.ts`, `useMobileAppSettings.ts`, new `src/lib/api.ts` (one axios client for a parish's calls), new `src/lib/serverMessage.ts`, `context/AuthContext.tsx`, and every service that calls a parish: `auth.service.ts`, `bulletinService.ts`, `noticeService.ts`, `articleService.ts`, `scheduleService.ts`, `eventService.ts`, `givingService.ts`, `myParishService.ts`, `notificationService.ts`, `communityService.ts`, `mobileAppSettingsService.ts`, and the direct calls in `EventDetailsScreen.tsx`, `EmailLoginScreen.tsx` and `DynamicForm.tsx`. Later tasks change their own service again, after this one.
- `communitySystem(settings)` answers `core`, `old` or `unknown`. It is the only reader of the marker.
- `serverMessage(error)` gives the first field error, then `message`, then `reason`, then a plain sentence. Never a status code, an address or a stack.
- A 401 whose message is exactly "Unauthenticated." signs out, keeps the parish as a guest and says so once, however many calls fail together. A 401 for a parish that is no longer open changes nothing. Any 401 from Delete my account signs out too, under the same rule about the open parish.
- When a parish's system changes, its cached answers are dropped, and an open gift or RSVP form closes with the spec's words.
- The email leaves the web address of My RSVPs, giving history and an event's status, and the `console` lines that print an answer or an error object go.
- The Supabase library, `src/lib/supabase.ts` and its use in `AuthContext` go.
- **Tests:** each kind of settings answer, and none; each message shape from both systems; the exact 401, another 401, five at once, one from the previous parish, and core's own wording on Delete my account; a parish that moves drops its cached campaigns and events and closes an open form, also when a gift or RSVP with an old id is refused first; no call has an email in its address; nothing from an answer in the console; a stored 1.2.1 sign-in still loads.

## Task 3: adding a family member

- **Files:** `app/(main)/add-family-member.tsx`, new `src/features/my-parish/domain/familyMember.ts`, `myParishService.ts`, `useMyParish.ts`.
- The question, the year, the two names, the date as a day, and the server's message, as the spec says. The rules are plain functions in `domain/`.
- **Tests:** the body for each choice on core, and the unchanged body on the old site; no answer chosen in advance; Yes without a year refused; a date under 18 with No refused; dates in time zones on both sides of UTC, and on the day clocks change; the words after a child is added.

## Task 4: the check page, and RSVP without signing in

- **Files:** new `src/features/check/CheckSheet.tsx`, new `src/features/check/message.ts`, new `src/features/events/components/GuestRsvpSheet.tsx`, `EventDetailsScreen.tsx`, `EventCard.tsx`, `eventService.ts`.
- `CheckSheet` opens `/api/mobile-app/guest-check` on the open parish and gives back a token, `failed` or `unavailable`. It may open only that address and Cloudflare's check address. It reads a message only when the page's address is that one and the shape is known. The user agent, cookies and storage stay as they are.
- The two choices, the form, a new check after a 403 or an expired check, and the server's words.
- Get tickets on core.
- **Tests:** messages of each type, a wrong address, a wrong shape, an oversized token, and silence for 30 seconds; another address refused; the exact RSVP body, with no sign-in token sent; what was typed is still there after a 403; the old site still says "Login required"; the ticket link only for `https` and only on core.

## Task 5: giving

- **Files:** `GivingFlow.tsx`, new `src/features/giving/domain/gift.ts`, `services/index.ts`, `hooks/useGiving.ts`, `types/`.
- On core, no Fortnightly and no donor fields. On both, the refusal's reason, the three campaign list states and the words when the payment page is closed. On iPhone the browser call says it was closed. On Android the app compares coming back to the front with the return link.
- **Tests:** the exact body on core for a named and an anonymous gift, with no email, phone or other name in it; the unchanged body on the old site; a 200 refusal shows its reason; closed, success link and failed link each show one screen, on both platforms, and a success that arrives after "closed" replaces it; a campaign list that fails and is tried again.

## Task 6: My children

- **Files:** new `app/(main)/my-children.tsx`, new `src/features/my-children/{service,passkey,useMyChildren,words}.ts`, new `src/features/my-children/ChildrenList.tsx`, `MyParishFlow.tsx`.
- `passkey.ts` is the only file that touches the library. It passes core's options through unchanged, uses the phone's own passkey, turns the library's answer into core's flat body (`clientDataJSON` and `attestationObject` for set-up; `credentialId`, `clientDataJSON`, `authenticatorData` and `signature` to confirm), and turns its errors into the spec's words.
- The children live in one component's state, never in the shared query cache. They are covered when the app is `inactive`, and removed as the spec lists.
- **Tests:** each row of the spec's table; the options and both bodies checked against samples written from core's contract; hidden for a 404 and for a phone without passkeys, and shown the same to a parent and to somebody with no children; the children gone after 5 minutes, in the background, on leaving, on sign-out, on a parish switch and on 403 `second_step_required`; nothing written to storage, the query cache or the console during a whole visit; an answer that arrives after the screen closed is dropped; screenshots blocked on this screen and allowed again after it.

## Task 7: notifications

- **Files:** new `src/features/notifications/services/{phoneToken,coreNotifications,oneSignalNotifications}.ts`, `communityNotifications.ts` (chooses one of the two), `useCommunityNotifications.ts`, `useNotificationSync.ts`, `NotificationPrompt.tsx`, `app/_layout.tsx`, `src/utils/onesignal.ts`.
- One interface with two adapters: `turnOn`, `turnOff`, `refresh`. The screens do not know which one they use.
- The token call, the check on 403, `previous_token`, the Android channel made before the permission is asked, the banner, and the tap. Apple puts our fields in `trigger.payload` and Google in `content.data`, so one function reads both.
- OneSignal waits: `setConsentRequired(true)` before `initialize`, then `setConsentGiven(true)` when a parish on the old site that sends notifications is opened, or at the start when a saved yes belongs to a parish not known to have moved. When a parish is found on core, its old yes stops counting, and consent is withdrawn if none is left. **First step:** read OneSignal's own source for both platforms and confirm that nothing is sent before consent. If something is, `initialize` itself waits instead. If a tap that starts the app is then lost, stop and report.
- The switch is on only after core's yes. A carried-over yes is tried again after a passing failure, and an accepted yes stays on when a repeat fails that way.
- **Tests:** each parish uses only its own adapter; a yes shows on only after the server's yes; the check, passed and closed; a changed token sends the old one, once; a no uses the last accepted token and deletes it; a yes carried over from the old site; sign-in and sign-out send the yes again; a tap from closed, background and open, once each, for this parish and another; a tap with a missing or unknown type does nothing; OneSignal gets no consent for a phone that only uses core, gets it for an updated phone with a saved yes, loses it when that parish moves and no other is left, and keeps it when one is; the switch stays off while a yes is waiting and after 409, 429, 503 and no connection, a carried-over yes is sent again at the next opening, and an accepted yes stays on when its repeat gets 429 or 503; no token in the console.

## Task 8: words for the stores

- **Files:** `store/app-store/{README,review-notes}.md`, `store/google-play/{README,policy-answers,listing}.md`, `privacy-policy.html` if its text names OneSignal or Supabase.
- The privacy answers, permissions, external services and "What's new" for 1.3.0. Drafts only: the project owner enters them.
- **Last:** the whole check run, then the app in the iPhone Simulator against synthetic parishes of both kinds, with screenshots of every changed screen in light and dark, at the smallest and largest iPhone sizes and with large text. Passkeys, notifications and Android are not proved here.

## Task 9: core, the domain file and the promise

- **Files:** `apps/api/src/app-link-routes.ts` and its test, `apps/api/src/compat/home-routes.ts` (a comment) and `home-routes.test.ts`.
- `assetlinks.json` lists both relations. A test pins that `phone_notifications` is a true or false in every 200 answer of `settings`, with and without keys and plan.
- **Must not break:** the two files hold public identifiers only, and answer 404 while the passkey settings are unset.

## Task 10: documents

- `architecture.md` (§13.5: the released app knows core; §13.6: the marker, and what 1.3.0 does on each system), `docs/roadmap.md` (A10d3f built, with the proof and the store release still to do; snapshot; next chunk), `docs/work-split.md`.
- New `docs/runbooks/app-release.md`: what to collect and where, Expo's build settings, the `staging` build, the two domain files on the old site (who prepares, merges and deploys them, and the check of both addresses), stopping the old site's sending when a parish moves, the phone proof as a list to tick, the phased release on each store, pausing it, and what to do when one phone fails.
- `docs/runbooks/app-passkey-setup.md` and `push-setup.md` point to it. The first names the new library.

## Security settings and the change that must break each test

| #   | Setting                                          | Change                               | Test that fails          |
| --- | ------------------------------------------------ | ------------------------------------ | ------------------------ |
| 1   | Children never reach storage or the shared cache | read them through the query cache    | whole-visit test (6)     |
| 2   | Children go after 5 minutes                      | drop the timer                       | clearing test (6)        |
| 3   | Children go when the app leaves the front        | drop the app state listener          | clearing test (6)        |
| 4   | A late answer is dropped                         | set it without checking              | late answer test (6)     |
| 5   | My children hints at nothing                     | hide it when the list is empty       | visibility test (6)      |
| 6   | User verification is asked for as core says      | overwrite it with `preferred`        | options test (6)         |
| 7   | Nothing personal is printed                      | log the server's answer              | console test (6, 7)      |
| 8   | "Under 18?" has no default                       | start it at No                       | form test (3, 4)         |
| 9   | The check page can't lead elsewhere              | allow every address                  | navigation test (4)      |
| 10  | A message counts only from the check page        | skip the address check               | message test (4)         |
| 11  | A guest's RSVP carries no sign-in token          | use the signed-in headers            | body test (4)            |
| 12  | No donor detail goes to core                     | send the email                       | body test (5)            |
| 13  | OneSignal waits                                  | start it for everyone                | consent test (7)         |
| 14  | Only the exact 401 signs out                     | sign out on every 401                | sign-in test (2)         |
| 15  | A store build needs its domain and services file | build without them                   | config test (1)          |
| 16  | A moved parish's yes doesn't start OneSignal     | keep counting it                     | consent test (7)         |
| 17  | No email in a web address                        | put it back in one call              | address test (2)         |
| 18  | Messaging doesn't start itself                   | remove the setting                   | Android project test (1) |
| 19  | The marker is always sent                        | leave the field out when it is false | settings test (9)        |

Each change is made once, seen to fail, put back and reported. The weakened code is never committed.

## Reviews

The app's diff gets the independent check and the second review that AGENTS §2 asks for, in fresh sessions, with core's five specs beside it. Core's small diff goes with it.

## Rollback

Before the store release: revert the app's pull request. After it: pause the phased release and submit a corrected version. Passkeys and notifications are each switched off in core without a release. Core's change to the domain file can be reverted alone.

## How it's proved

- **Here:** the tests, the Simulator run and the build.
- **On phones, with the milestone staging proof:** the list in `docs/runbooks/app-release.md`: a passkey set up, used, expired and reset; a child seen and removed; the recent-apps view; RSVP with the check; a gift finished and a gift closed; notifications on core and on the old site on the same phone, with the app closed, in the background and open; a changed token; a parish that moves. One iPhone and one Android phone.
- **Not before that:** the production build is not submitted.
