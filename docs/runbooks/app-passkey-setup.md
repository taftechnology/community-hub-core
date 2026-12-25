# Set up app passkeys (My children in the app)

The parent's second step in the Parish Hub app is a passkey ([ADR 0045](../adr/0045-a-parents-second-step.md)). It is off until an environment sets `app_passkey`. While it is off, the seven app calls and the two public files answer 404, and nothing changes for a parishioner.

Only the project owner runs the applies here. The values are public identifiers, not secrets.

## Do not switch it on until

1. An app build exists that carries the passkey library (`react-native-passkey`) and the associated domain `webcredentials:<apex>`. That is version 1.3.0 ([`app-release.md`](app-release.md)). The apex is the environment's community host zone.
2. The apex serves no content written by users. A script on the apex website could ask a parent's phone for the passkey.
3. For production: the staging proof below has passed on one iPhone and one Android phone.

## What to collect

| Value                 | Where it is                                                                                                                                                                                     |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ios_app_id`          | The Apple Developer team id, a dot, and the app's bundle id                                                                                                                                     |
| `android_package`     | The Android package name of the store app                                                                                                                                                       |
| `android_cert_sha256` | Google Play Console, App signing: the SHA-256 fingerprint of the **app signing key**, in upper case with colons. Add the upload key's only for builds installed without the store. One to five. |

## Switch it on

1. Set `app_passkey` in the environment's variables, as the other public settings are.
2. Plan, read the plan, and apply as [`apply-staging-au.md`](apply-staging-au.md) says. Only the task definition and the service change.
3. Check both files on the apex. Each must answer 200 with no redirect and `application/json`:
   - `/.well-known/apple-app-site-association`
   - `/.well-known/assetlinks.json`

## Production before the cutover

The old site still serves the production apex, so core's two files cannot be reached there yet. Until the cutover, put the same two files on the old site at the same paths, with the same bodies core serves. They go there before 1.3.0 is submitted: [`app-release.md`](app-release.md) has the steps. Check them as in step 3. After the cutover core serves them, and nothing else changes: a passkey belongs to the domain, not to the server.

## Proof on real phones

Use synthetic accounts on staging, on one iPhone and one Android phone with a screen lock.

1. Sign in with an email code. Set up the passkey. The notice email arrives.
2. My children lists the child, with no more than the name, relationship, date or year of birth, and gender.
3. Wait more than 5 minutes. The list asks for the passkey again, and the phone asks for the face, finger or passcode.
4. Remove a child. Restore it in Family Records.
5. Reset the passkey from Contact Details. The app signs out, the reset email arrives, and the old passkey no longer works.
6. Record the origin each phone sent. Core expects `https://<apex>` from iOS and `android:apk-key-hash:...` from Android. If a set-up is refused on one kind of phone only, look here first.

## Switch it off

Set `app_passkey` to null and apply. Stored passkeys stay and do nothing. Do not delete them without the project owner: every parent would have to set up again.

## A parent who lost their phone

An organisation owner or admin opens the parent's Contact Details, checks who is asking, and uses **Reset app passkey**. It signs the parent out of the app and removes the passkey in every parish they belong to.
