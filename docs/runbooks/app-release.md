# Release the Parish Hub app (1.3.0)

How the app version that knows core reaches people's phones (spec `docs/specs/2026-12-24-app-release.md`). The app is in its own repository, `Community-Hub-Mobile-App`.

The project owner runs every build, submission, apply and deploy here. Work from top to bottom: the order matters.

1. Both pull requests are merged. Nothing changes for anyone.
2. Expo's build settings are filled in.
3. The `staging` build passes on one iPhone and one Android phone.
4. The two domain files are on the old site.
5. 1.3.0 is submitted, as a phased release.
6. Later, for each environment: passkeys ([`app-passkey-setup.md`](app-passkey-setup.md)) and notifications ([`push-setup.md`](push-setup.md)) are switched on.

## What to collect

| What                              | Where it is                                                                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Google's services file            | The Firebase project of the Android app, Project settings, the Android app, `google-services.json`. Its package name must be the store app's      |
| The app signing key's fingerprint | Google Play Console, the app's App signing page: the SHA-256 fingerprint of the **app signing key**, not the upload key                           |
| Apple's team id                   | The Apple Developer account, Membership details                                                                                                   |
| One iPhone and one Android phone  | Each with a screen lock. The Android phone also needs a password manager that saves passkeys. The Simulator can't prove passkeys or notifications |
| Two synthetic accounts on staging | A parent with one child, and an adult with no child                                                                                               |

In Google's console, limit the services file's API key to this app: its package name, its signing fingerprint, and only the Firebase APIs it uses. The key is a public identifier, not a secret, and still stays out of both repositories. Leave Google Analytics off.

## Expo's build settings

In Expo, open the project's **Environment variables**. `staging` builds read the **preview** environment and `production` builds read **production**.

| Name                       | `preview` (the staging build)           | `production`                                                          |
| -------------------------- | --------------------------------------- | --------------------------------------------------------------------- |
| `APP_PASSKEY_DOMAIN`       | Staging's community zone, the bare host | The production community zone, the bare host                          |
| `GOOGLE_SERVICES_JSON`     | The services file, as a file            | The services file, as a file                                          |
| `EXPO_PUBLIC_API_BASE_URL` | `https://` and the same host            | Leave it out, or `https://` and the same host as `APP_PASSKEY_DOMAIN` |

- Choose **Plain text** or **Sensitive**, never **Secret**. Expo's command line can't read a secret one, and then it sets up the app without it.
- A bare host has no `https://`, no path, no port and no wildcard.
- A store build stops with the missing name when a value isn't there, and stops when the address and the passkey domain differ. Fix the setting. Don't remove the check.

## The staging build

Staging must be up, with its passkey and push settings on. The milestone proof does that, under its own approved spec.

1. In the app's repository, on `main`, with nothing uncommitted:

   ```bash
   npx eas-cli build --platform all --profile staging
   ```

2. Write down both build numbers. `staging` and `production` builds share the version 1.3.0 and one run of build numbers, so **the number is the only thing in the store consoles that tells them apart**.
3. Put the iPhone build in TestFlight for **internal testers** only, and the Android build on Google's **internal testing** track only.
4. Open it. The parish list must say **Test version**.

Never add a `staging` build to a store version, never promote it, and never give it to external testers. When the proof is over, expire the build in TestFlight and deactivate the internal testing release.

## Proof on two phones

Tick every line on both phones. Write down the phone, its system version and the build number. Use synthetic accounts and communities only.

**Two kinds of parish**

- [ ] A parish on core opens: home, events, notices, bulletins, Mass times and the inbox.
- [ ] A parish on the old site opens in the same way, if staging's list has one. If not, check it in the `production` build before it is submitted, as a guest.

**Family and My children**

- [ ] Adding a family member asks "Is this person under 18?". With Yes, there are no email, phone and address fields.
- [ ] The passkey part of [`app-passkey-setup.md`](app-passkey-setup.md), "Proof on real phones", passes.
- [ ] Closing the phone's own passkey sheet goes back with no error.
- [ ] With the children on screen, open the phone's list of recent apps. No child can be seen in it.
- [ ] Go to another app and come back. The children are gone, and Continue shows.
- [ ] Android: a screenshot of the children's list is refused, and one of another screen works.

**RSVP without signing in**

- [ ] As a guest, RSVP with email. The check opens inside the app and passes, and the RSVP is in the staff list as "App guest".
- [ ] An event with a ticket link shows **Get tickets**, and it opens in the browser.

**Giving, with Stripe's test cards**

- [ ] A paid gift returns to the app and shows the thank-you with the right amount.
- [ ] Closing the payment page shows "You closed the payment page", not a thank-you and not a failure.
- [ ] Android: turn on "Don't keep activities" in the developer options and pay again. The app must not claim a result it doesn't know. Turn the option off afterwards.

**Notifications**

- [ ] The part "Check it with one phone of each kind" in [`push-setup.md`](push-setup.md) passes.
- [ ] A notification arrives with the app open (once, as a banner), in the background, and closed.
- [ ] A tap opens the right list in all three cases. For another parish, it says which one.
- [ ] The phone follows an old-site parish and a core parish. A notification from each arrives once, and a tap on each works. This is the one that can fail because the app carries two notification libraries.
- [ ] **Android, old-site parish: must pass before anything is submitted,** because every parish is on the old site at the release. Send one notification with the app open, one with it in the background, and one with it closed. Each shows once, never twice, and its tap opens the right list.
- [ ] Turning notifications off for one parish leaves the other's on.

**Signing in**

- [ ] After an administrator ends the person's sign-in, the next screen says "Please sign in again." and the parish stays open.
- [ ] Sign out and sign in as the other account. Nothing of the first person's family or requests shows, even for a moment.

### When one phone fails

| What fails                            | Look here first                                                                                                                                                       | What to do                                                                                                                                                                                                                                                 |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The passkey, on one kind of phone     | The domain file on the apex, then the bundle id and team id (iPhone) or the signing fingerprint (Android). Apple keeps its own copy of the file for up to a day or so | Fix the value, then delete the app and install it again. The rest can go ahead: leave `app_passkey` unset until both phones pass                                                                                                                           |
| Notifications, on one kind of phone   | The app was installed from the store's test track, the bundle id, or the Google project id in the ops console                                                         | Fix the value. The rest can go ahead: leave `enable_push` off until both phones pass                                                                                                                                                                       |
| Old-site and core notifications clash | Repeat with one parish at a time, to be sure                                                                                                                          | Don't submit this build. Leaving `enable_push` off doesn't help, because both libraries are still in the app. Lane A makes a build without `expo-notifications`, so old-site parishes work as before, and core's notifications wait until OneSignal is out |
| Anything else                         | The API's log for the same minute. It has no names, addresses or tokens                                                                                               | Fix it in a pull request, build `staging` again, and repeat that part                                                                                                                                                                                      |

## The two domain files on the old site

The old site serves the production apex until the cutover, and has neither file. Phones read them when the app is installed or updated, so they are there **before** the submission. They switch nothing on.

1. The project owner gives lane A the signing fingerprint and the team id. Both are public identifiers.
2. Lane A prepares a small pull request in the old site's repository. The two files have the bodies core would serve, at `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json`.
3. The project owner merges and deploys it.
4. Check both, with `APEX` set to the production apex. Each must print `200 application/json`, with no redirect. A site's bot protection can answer 403 to a script, and Apple and Google are scripts too, so 403 is a failure, also when a browser opens the page.

   ```bash
   curl -s -o /dev/null -w '%{http_code} %{content_type}\n' "https://${APEX}/.well-known/apple-app-site-association"
   ```

   ```bash
   curl -s -o /dev/null -w '%{http_code} %{content_type}\n' "https://${APEX}/.well-known/assetlinks.json"
   ```

After the cutover core serves the same two files, and the old site's copies no longer matter.

## Submit 1.3.0

**Don't use `npm run release` for this version.** It raises the number first, so it would send 1.3.1. The version in the repository is already 1.3.0.

1. Enter the new store answers and texts from the app repository's `store/` folder: the App Store's privacy answers and review notes, and Google's data safety form.
2. Check that the review account still works ([`app-review-account.md`](app-review-account.md)).
3. On `main`, with nothing uncommitted:

   ```bash
   npx eas-cli build --platform all --profile production
   ```

4. Write down both build numbers, and check that each is higher than every `staging` build's.
5. Install both from TestFlight and the internal testing track. The parish list must **not** say Test version. Open one parish on the old site as a guest: home, events, giving up to the payment page, and notifications.
6. **App Store:** make version 1.3.0, choose the build by its number, turn on **Phased Release for Automatic Updates**, and submit it for review.
7. **Google Play:** make a Production release with the bundle of that version code, set the rollout to 10%, and submit it. Raise it to 50% and then 100% over a week, if nothing is wrong.

During Apple's 7 days, anyone can still get the new version by hand in the App Store.

## Watch it, pause it

Each day of the rollout, look at the crash reports in both consoles, at new reviews, and at what parishes tell support.

- **App Store:** App Store Connect, the version, **Pause Phased Release**. It can stay paused for 30 days in all.
- **Google Play:** Production, Releases, Manage rollout, **Halt rollout**.

Pausing stops new phones only. Whoever has the version keeps it, and an installed version can't be taken back. Fix the fault, raise the version, and submit again: from 1.3.1 on, `npm run release` does both. Commit `package-lock.json` too, which that command leaves changed.

**Don't send an over-the-air update** to go from 1.2.1 to 1.3.0. This version has new native libraries, so it can only come from the stores.

## When a parish moves to core

Do these with the parish's move, whatever else is in it:

1. **Check for tickets sold in the app.** Core can't sell them yet. If the parish sells them there, tell it before the move.
2. **Stop the old site's notifications for that parish,** in its own settings on the old site. Otherwise a phone can get the same news twice.
3. Everyone signed in to the old site is asked to sign in again, once. Tell the parish.
4. A phone that said yes to notifications keeps its yes. It registers with core the next time the parish is opened, and may ask "Keep getting notifications?" first.
