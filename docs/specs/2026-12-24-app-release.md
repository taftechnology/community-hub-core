# Spec: The Parish Hub app release for core (1.3.0)

Slug: app-release
Status: approved (2026-12-24, Abdus Salam)
Architecture refs: §1 rules 1, 4, 5, 6 and 8, §12.1, §13.5, §13.6, §21.1; ADR 0017, ADR 0033, ADR 0044, ADR 0045, ADR 0048
Roadmap row: App release for A10d3 (lane A, A10d3f)
Sensitive: yes (children's data; authentication), so it has the full plan and a second review

## Problem

Five finished chunks wait for a new version of the Parish Hub app: family members (A10d3b), RSVP without signing in (A10d3d), My children (A10d3e), giving (A10d4) and notifications (A3c). Until it is out, a parent can't see their children in the app, a visitor can't RSVP, the reason a gift was refused disappears after a few seconds, and nobody whose parish is on core gets a notification.

Every parish is still on the old Laravel site today. They move one at a time, so one version of the app has to work with both systems for months.

## Scope

In:

- The app's side of the five chunks, in the app's own repository (`Community-Hub-Mobile-App`), as version 1.3.0.
- One rule for telling a parish on core from one on the old site.
- Automatic tests and checks for the app, which has none.
- Test builds that talk to staging, and the steps to prove them on one iPhone and one Android phone.
- One small change in core: the file Android reads to link the app to the domain.
- The store privacy answers and review notes, as text in the app's repository.

Out:

- **Sending anything to a store.** Building and submitting 1.3.0 to the App Store and Google Play is the project owner's step, after the phone proof. So is every apply.
- Moving the app into core's repository, white-label apps, and core's own `/v1` calls in the app. They come after this release.
- New features for a parish on the old site.
- Paid tickets in core (B8), and articles (C3).
- Removing OneSignal. That happens after the last parish has moved.
- Moving the app's sign-in token to the phone's secure storage. It is where it is today, and it does not open a child's record without the passkey. Listed as a later improvement.

## Behaviour

### Which system a parish is on

Core always sends `phone_notifications`, true or false, in `mobile-app/settings`. The old site never does. The app has one function that reads it: a true or false means core, a missing one means the old site.

- **A parish on the old site sees the app as it is in 1.2.1,** apart from the fixes marked "both" below.
- While the settings are loading or can't be read, a screen that differs between the two shows its loading or error state. It never guesses.
- A parish that moves while the app is open is picked up the next time the settings are read, within 5 minutes. When the answer changes, the app drops everything it had stored in its cache for that parish and reads it again, because campaigns and events have new ids on core. An open gift or RSVP form closes with "Your parish's app was updated. Please start again." A gift or RSVP sent in the minutes before the app has noticed carries an old id. Core doesn't know it, so it refuses, and no money is taken. The app then reads the settings again and closes the form with the same words.

### Adding a family member

On core:

- "Is this person under 18?" is required, with no answer chosen in advance.
- **Yes:** the year of birth is required and the full date is optional. A full date fills the year. The app sends the date, or the year when there is no date.
- **No:** the date is optional, as today. A date that makes them under 18 shows "This date of birth is under 18. Choose Yes, or check the date." and sends nothing.
- **For a child,** the email, phone and address fields are hidden and not sent. Core never keeps them for a child added in the app (A10d3b), so asking for them would mislead a parent. (Added while building.)
- `first_name` and `last_name` are sent beside `name`.
- After a child is added: "Added. Children aren't shown in this list." and, when My children is available, "You can see them in My children."

Both systems:

- The date is sent as the day that was picked. Today it is turned into UTC first, so in Australia it can be saved one day early.
- A refused add shows the server's own message: the first field error, or its message. Today it shows "Request failed with status code 422".
- A successful add says "Family member added." Today it says "Family member added effectively". (Added while building.)

### My children (core only)

My Family gains **My children**, for everyone who is signed in, with or without children, so it hints at nothing. It is hidden when `GET mobile-app/second-step` answers 404: the old site, or passkeys not switched on. It is also hidden on a phone that can't use passkeys.

| State                                     | What the app shows                                                                                                         |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Passkey not set up, signed in recently    | "To see your children's records, set up a passkey. You'll use this phone's face, fingerprint or passcode." with **Set up** |
| Not set up, signed in over 10 minutes ago | "Please sign in again with a new email code, then set up your passkey." with **Sign in again**                             |
| Set up, step closed                       | "Confirm it's you to see your children's records." with **Continue**                                                       |
| Step open                                 | The children: name, relationship, date or year of birth, and gender                                                        |
| Step open, no children                    | "No children are linked to you. If that's wrong, contact your parish."                                                     |
| The person cancels the phone's own sheet  | Back to where they were, with no error                                                                                     |
| This phone doesn't have the passkey       | "This phone doesn't have your passkey. Use the phone you set it up on, or ask your parish to reset it."                    |
| The phone can't store a passkey           | "Your phone can't save a passkey. Turn on a screen lock and a password manager in its settings, then try again."           |
| Any other refusal                         | The server's message                                                                                                       |

- **Children are held in memory only.** They are never written to the phone, never logged, and kept out of the app's shared cache. They are removed when 5 minutes have passed since the confirmation, when the app goes to the background, when the person leaves the screen, signs out or switches parish, and when the server says the step is closed.
- The list is covered as soon as the app stops being in front, so the phone's list of recent apps doesn't show it. On Android, screenshots and recordings of this one screen are blocked.
- **Remove** asks "Remove this child's record? Your parish can restore it for 30 days." Then it shows the server's message.
- The passkey is made and used by the phone itself, not by a separate security key.

### RSVP without signing in (core only)

- A guest on an event sees two choices: **Log in** and **RSVP with email**.
- RSVP with email asks for a name, an email, an optional phone, the status (Attending, Maybe, Pending or Declined) and "Is this about someone under 18?", with no answer chosen in advance.
- **Continue** opens core's check page in a small web view on the parish's own address. When the check passes, the app sends the RSVP and shows the server's answer.
- After a 403 or an expired check, the app offers a new check and keeps what was typed.
- When the check page can't be opened: "RSVP with email isn't available right now. You can log in instead."
- The web view keeps its normal user agent, cookies and storage. It may open only the parish's own address and Cloudflare's check address. The app accepts a message only from that page, only in the known shapes, and gives up after 30 seconds with **Try again**.
- On the old site a guest gets "Login required", as today.

### Events with a ticket link (core only)

Core sends every event as free, with the address of its ticket page when it has one. The app has never used that address, so an event that sells tickets elsewhere would say "Free". With an address the app shows **Get tickets**, which opens it in the browser, in place of "Free" and the registration fee. RSVP stays.

### Giving

On core:

- No Fortnightly, and no name, email or phone. The donor gives those to Stripe's page. "Donate anonymously" stays.
- The app sends no donor detail. An anonymous gift sends the name "Anonymous", which core reads as the choice.

Both systems:

- **A refused gift shows the server's reason, and it stays on the screen.** Core answers a refusal with a normal 200. Today the app shows the reason in a small message that disappears after a few seconds. (Corrected while building: the approved text said the app shows nothing.)
- The campaign list has a loading state, an error state with **Try again**, and an empty state.
- **When the donor closes the payment page,** the app says: "You closed the payment page. If you finished paying, your gift went through and a receipt is on its way. If you didn't, you haven't been charged." with **Back to Give**. It can't know which, so it says neither "thank you" nor "failed".
- The call to Supabase is removed, and the Supabase library with it. The call never runs, because neither system returns the gift it needs, and sign-in already uses the parish's own server.

The old site keeps its donor fields, because it refuses a gift without an email, and it keeps Fortnightly.

### Notifications

The app has two ways to get them, and one parish uses only one:

|              | On core                               | On the old site                  |
| ------------ | ------------------------------------- | -------------------------------- |
| Shown when   | `phone_notifications` is true         | `push_notifications` is true     |
| What is sent | the phone's own Apple or Google token | the OneSignal id, as today       |
| Where        | `POST mobile-app/phone-notifications` | `mobile-app/notification-choice` |

On core:

- The question, the switch and their words stay as they are.
- A yes asks for the phone's permission, then its token, then tells the parish. The switch shows on only after the parish has answered yes.
- A first yes from someone who isn't signed in needs the check: on 403 `check_required` the app opens the same check page as RSVP and sends the yes again.
- The yes is sent again each time the parish is opened, and after signing in or out. If the token has changed, the last one that parish accepted goes with it as `previous_token`.
- A no is sent with the last token the parish accepted. If it can't be sent, the switch stays on and says so.
- **A parish that moves from the old site keeps its yes.** The next time it is opened the app registers the phone with core. If the check is needed, the app asks once, "Keep getting notifications from St Mary's?", with **Keep them on** and **Turn off**. Closing it counts as off, and the menu then offers to turn them on, as it does today.
- **The switch turns on only when core has accepted the yes.** Until then it is off, also for a yes carried over from the old site. A refused yes leaves it off and shows the server's message: too many phones (409), too many tries (429), or not available right now (503). A carried-over yes that couldn't be sent for a passing reason (429, 503 or no connection) is tried again the next time the parish is opened, with no message. Once core has accepted a yes, the switch stays on when a later repeat fails for a passing reason, because core still has it.
- One Android channel, `community`, named "Parish notifications".
- **A tap** opens that kind of item's list when the notification is from the open parish. Otherwise it says which parish it is from, as today. It works when the app was closed, in the background or open.
- With the app open, a notification shows once, as a banner.
- The inbox needs no change.

**OneSignal stays as it is today.** It starts with the app on every phone, also for someone who only uses a parish on core, until it is taken out after the last parish has moved. Core sends it nothing, and the app tells it nothing about a parish on core.

The old site must stop sending for a parish when it moves, or a phone could get the same news twice. That is a step in the parish's move, and the runbook lists it.

### A sign-in that has ended (both)

A core sign-in lasts 30 days, and an old site's sign-in stops working when the parish moves. Today the app still looks signed in and every signed-in screen fails. When the server answers 401 with "Unauthenticated.", the app signs the person out, stays in the same parish as a guest, and says "Please sign in again." **Delete my account** does the same on any 401 from the parish that is open, because core words that one answer differently. Every other 401 shows its message and signs nobody out. An answer that came back from another address, after a redirect, signs nobody out either. Nor does it sign anybody in: a sign-in counts only when the parish's own address gives it.

### A shared phone (both)

Added while building. Today the family list and certificate requests are kept for a few minutes by parish, not by person, and signing out doesn't clear them. So on a shared phone the next person to sign in could briefly see the last person's family. From 1.3.0 everything about a person is cleared whenever the person changes.

## Data

No new table or column in core, and no migration.

| On the phone                        | Class        | Notes                                                                                   |
| ----------------------------------- | ------------ | --------------------------------------------------------------------------------------- |
| The last token each parish accepted | confidential | New. In the app's storage, so a changed or removed phone can be named. Deleted on a no. |
| The yes or no for each parish       | confidential | As today                                                                                |
| Children                            | restricted   | Memory only, as above                                                                   |
| What a guest types in an RSVP       | confidential | Memory only, until the RSVP is sent or closed                                           |

## Rules touched

- **Rule 4 (children).** The app is where a parent reads their own child. ADR 0045's step guards it, and the memory-only rule limits what a lost or shared phone can show. No child reaches a notification, a shared cache, a log or an error report.
- **Rule 1 (residency).** A signed-in person opens their own data on their own phone, which the rule allows. The phone's token goes to core in Sydney, not to another company.
- **Rule 5.** No name, email, token, passkey or child in a log line, in a release build or a development one. Several of today's `console` lines print a server's whole answer. They are removed from every file that calls a parish. Three calls (My RSVPs, giving history and an event's status) also put the person's email in the web address. Neither system reads it there, because both know the person from the sign-in, so it goes.
- **Rule 6.** No analytics and no session replay. Google's messaging library is added, without Google Analytics, and it does not start itself. A test on the generated Android project pins both.
- **Rule 8.** Google's services file goes into Expo's build settings, not the repository. Its key is a public identifier, and it is limited to this app in Google's console.

## Contracts

The app calls what core already serves (specs `2026-12-20-mobile-family-members`, `2026-12-22-mobile-guest-rsvp`, `2026-12-22-my-children-in-the-app`, `2026-12-22-app-giving`, `2026-12-24-push-and-inbox`). Nothing new is added to core's API. Two things change in core:

- **`/.well-known/assetlinks.json`** gains the relation `delegate_permission/common.handle_all_urls`, beside `get_login_creds`. Google's passkey guide lists both. The app declares no links it wants to open, so nothing else changes on a phone.
- **`phone_notifications` becomes a promise.** Core always sends it as true or false. A test and architecture §13.6 say so, because the app relies on it.

### Libraries

| Library                            | Licence | Why                                                                                                                                                                                                          |
| ---------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `react-native-passkey` 3.7         | MIT     | The passkey. The A10d3e spec named `react-native-passkeys`. That one is pinned to an early test version of Google's library and has an open report of a crash on Android. This one uses the released version |
| `expo-notifications` 58            | MIT     | The phone's own token, the Android channel, and taps. OneSignal's token can't be used on Android: it belongs to the Google project OneSignal is set up with, not to one core can send to                     |
| `expo-screen-capture` 58           | MIT     | Blocks screenshots of the children's list on Android                                                                                                                                                         |
| `jest-expo` 58 and Testing Library | MIT     | Tests. Development only                                                                                                                                                                                      |

Checked in a scratch copy of the app on 2026-12-24: with the first three beside OneSignal, the native projects generate, the store build gets Apple's production setting and the domain link, and the types pass. The iPhone app compiles and links with all of them. It was not run, and Android was not built: that needs Expo's build service.

### Builds

- **`staging`** is a new build profile: signed for the stores, so Apple's production address accepts its tokens, with staging's address and domain. It shows "Test version" on the parish list, and goes only to TestFlight's internal testers and Google's internal testing track. It must never be promoted.
- **`production`** lists only the production domain.
- The addresses come from Expo's build settings. They are not in either repository.

## The order of the release

1. The two pull requests, core's and the app's, are reviewed and merged. Nothing changes for anyone.
2. **The phone proof,** with the next milestone staging proof. Staging's passkey and push settings are switched on, with staging's own keys, and the `staging` build is tested on one iPhone and one Android phone.
3. **The two domain files go on the old site,** which still serves the production address and has neither file today. A phone reads them when the app is installed or updated, so they are there before the release. They switch nothing on. Lane A prepares them as a small pull request in the old site's repository, once the project owner has given the app signing fingerprint. The project owner merges and deploys it. Core serves the same two files after the cutover.
4. **The project owner submits 1.3.0,** as a phased release on both stores. Every parish is still on the old site, so people see the fixes and nothing else.
5. Core's passkeys and notifications are switched on in production later, as their runbooks say. The first parish on core gets them with no further release.

If the release goes wrong, pause the phased release and submit a corrected version. An installed version can't be taken back.

## Cost

No new paid service and nothing billed by the hour or month. Google's Firebase project is free and is already needed by ADR 0048. Builds use the existing Expo account. GitHub's checks run in the free allowance for private repositories. This chunk does not unpark staging. The milestone proof does. It is a chunk of its own, and its approved spec names the reason, the monthly cost, the hours and the re-park (AGENTS §6). Step 2 waits for that spec.

## Risks

- **Two notification libraries in one app.** Both listen for the same messages and taps, and neither documents working with the other. It builds, but only real phones can prove it. The proof covers both parishes on one phone, app open, in the background and closed. If they clash, the fallback is a build without `expo-notifications`: 1.3.0 is released without core's notifications, and OneSignal is taken out later. Nothing else in this release depends on it.
- **The passkey fails on one kind of phone.** Usually the domain file or the signing fingerprint. The runbook says where to look. The feature stays switched off until both phones pass, and the rest of the release can go ahead.
- **A phone that updated before the domain files were there** may not see them for some days. Step 3 comes before step 4 for this reason.
- **Someone mistakes one system for the other.** One function decides, with tests for both kinds of answer and for no answer.
- **The app tells somebody they are signed out when they aren't.** Only the exact answer above does it.
- **A staging build reaches the public.** It is labelled, it lists only staging's parishes, and it stays on the internal tracks.
- **Children in the phone's recent apps.** The list is covered when the app leaves the front, and the proof checks it on both phones.

## Laravel parity

The app replaces no Laravel screen. For a parish on core, against today's app on the old site:

| Today, on the old site                                           | On core, from 1.3.0                                                                        |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Add a family member                                              | **Changed:** asks "under 18?", and a child isn't in the family list (decided with A10d3b)  |
| Children in the family list                                      | **Changed:** in My children, after the passkey (ADR 0045)                                  |
| A guest can't RSVP                                               | **Changed:** they can, after a check (decided with A10d3d)                                 |
| Weekly, fortnightly, monthly or yearly gifts                     | **Changed:** no fortnightly (decided with A10d4)                                           |
| Donor's name, email and phone in the app                         | **Changed:** on Stripe's page (ADR 0033)                                                   |
| Anonymous gifts                                                  | **Kept**                                                                                   |
| Paid tickets in the app                                          | **Later**, with B8, as the earlier RSVP specs say (O2). A ticket link opens in the browser |
| Notification question, switch, menu card, taps and inbox         | **Kept**, sent by core (ADR 0048)                                                          |
| Certificates, RSVPs, My RSVPs, giving history, delete my account | **Kept**, unchanged                                                                        |

## Decisions of the project owner (2026-12-24)

- **O1. A parish on the old site keeps today's app,** apart from the fixes. The A10d4 list said to remove the donor fields, but the old site refuses a gift without an email. **Yes.**
- **O2. Get tickets.** Show the ticket link on core instead of "Free". It isn't on the earlier lists. Buying a ticket inside the app stays unavailable on core until paid RSVP (B8) is built, so a parish that sells tickets in the app today loses that when it moves. **Yes.** Check each parish for in-app ticket sales before it moves.
- **O3. Start OneSignal only for people who need it.** **Not in this release.** It stays as it is today.
- **O4. Sign out when the sign-in has ended.** It isn't on the earlier lists either, and every core sign-in ends after 30 days. **Yes.**

## Out-of-band

- **From the project owner, for the phone proof, not for building:** access to the app's Google Firebase project, or a new one; the app signing fingerprint in the Play Console; one iPhone and one Android phone with a screen lock. The Apple team id can be read from this Mac.
- **Store answers.** The privacy answers change a little: the phone's token goes to our own service, OneSignal stays as declared today, and Supabase is gone. The drafts are part of this chunk and the project owner enters them.
- **Privacy notice.** It names Apple and Google for notifications, which is already on the list from A3c.
- **Two pull requests for one spec** (AGENTS §9), because the app has its own repository. Both say so. The old site's two files are a separate small change in that repository, prepared as a no-spec chore and checked by opening both addresses after the deploy.
- No ADR. ADR 0044, 0045 and 0048 already hold the decisions. The choice of library is the chunk owner's.
