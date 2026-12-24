# ADR 0048: Push notifications straight to Apple and Google

Status: accepted (2026-12-24, Abdus Salam)
Date: 2026-12-24
Spec: `docs/specs/2026-12-24-push-and-inbox.md`
Changes: architecture §12.3 rule 10, §13.5, §21.1 (subprocessor register), Q6 (closed) and the module table; extends ADR 0046 and ADR 0047

## Context

Laravel and the installed app send notifications through OneSignal, which passes them to Apple (APNs) and Google (FCM) and stores them in the European Union. Every notification reaches a phone through Apple or Google whatever we use. The project owner decided on 2026-12-24 to leave OneSignal out of core, to show an item's title as Laravel does, and to keep the Turnstile check on turning notifications on.

## Decision

1. **Core calls Apple and Google itself,** from Sydney, through a `PushProvider` port with one adapter for each. No other company is in between.
2. **They get the community's name and app address, the item's title, type and id, and the phone's token.** Only for an item anyone can already read. Never its text, a person's name or address, a contact id or a group.
3. **A stored phone is a yes.** A no deletes it. The link to a contact lasts only while the person is signed in.
4. **Turning on without a sign-in needs a Turnstile check,** as every signed-out write does. It uses the shared verifier, which doesn't tie a solved check to one page; the rate limit and the daily limit bound that. A phone that's already saved, or whose token changed, isn't asked again.
5. **At most once, as for email (ADR 0046).** Neither service recognises a repeat. A phone whose answer was lost is counted as unsure and never sent to again. An answer of "not now, try again" is, as both services ask, until 48 hours after the notification was due.
6. **Push has its own switch, audience, sender and plan key.** Email's rules on who may send, once only, and support operators apply unchanged.
7. **One community starts at most 4 notifications in 15 minutes.**

## Consequences

- Nobody on core gets notifications until a new version of the app is released, because the installed one only knows OneSignal ids.
- A title leaves Australia and shows on locked phones. Staff are told so where they turn the notification on.
- Apple and Google can tell which phone follows a parish. That is already so today, through OneSignal.
- We keep two sets of keys, and handle dead tokens and retries ourselves.
- "Sent" means accepted by Apple or Google, not shown on the phone. Apple keeps only the latest notification for a phone that is off, so the inbox is the full list.

## Alternatives rejected

- **OneSignal.** A third company holding every notification for 30 days, and a monthly charge above 1,000 phones.
- **Google's service for iPhones too.** One adapter instead of two, but every iPhone notification would pass through Google, and the iPhone app would need Google's software.
- **Expo's push service.** Another company in between.
- **Fixed words with no title.** Safer on a locked phone, but people couldn't tell what is new.
- **Trying again after a lost answer.** Some phones would buzz twice.
