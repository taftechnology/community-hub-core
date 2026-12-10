# Local dev stack

`pnpm dev:local` runs the API, the community admin and the ops console on this Mac with made-up data. It opens a separate Chrome window, ready to use. Nothing reaches AWS, Stripe or staging.

Spec: [`docs/specs/2026-12-09-local-dev-stack.md`](specs/2026-12-09-local-dev-stack.md). The same stack runs `pnpm proof rehearse` ([architecture.md](../architecture.md) §23).

## What it needs

- Docker, running.
- `openssl`.
- Google Chrome.
- `pnpm install` done.
- Ports 8443 and 54329 free.

## What it prints

A ready block with:

- the ops operator's address and enrolment code;
- the community owner's address, the community and the set-up code.

After that, each email the API "sends" is printed as it happens: sign-in codes and invitation links.

## Ops console

1. Click **First time? Enrol with your codes**.
2. Enter the email, then **Send code**.
3. Paste the email code and the enrolment code, then **Verify**.
4. Click **Create passkey**, then **Create passkey** again. The second one goes on the window's virtual security key.
5. Click **Sign in with a passkey**.

A write asks for a ticket reference and a passkey check.

## Community admin

1. **Sign in**, then the email, then the code from the terminal.
2. Enter the set-up code.
3. Set up two-step sign-in. A passkey works.
4. Save the backup codes.

## Notes

- Passkeys are virtual devices in that window only. There is no Touch ID.
- A passkey prompt only works in the tab you are looking at.
- Extra tabs in the window get the same passkeys.
- A second admin passkey is refused in this window.
- Bulletins and media need S3. They show "could not be loaded".
- Fake Stripe Checkout runs on `checkout.localhost`.
- Do not attach another DevTools or Playwright client to that window. When one connects and leaves, Chrome's virtual passkey devices stop answering (found on 2026-12-09).

## Stopping

Press Ctrl-C in the terminal, or close the Chrome window. Everything is removed, the database included.

## Errors

A failed start prints one short line.

| Word                      | Meaning                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `docker`                  | Docker is not installed or not running.                                                                        |
| `port-busy` _N_           | Port _N_ (8443 or 54329) is in use. Stop what holds it.                                                        |
| `openssl`                 | `openssl` is not installed or not on the path.                                                                 |
| `chrome`                  | Google Chrome could not be started.                                                                            |
| `build`                   | A build failed: the workspace packages, the community admin, the ops console, or a module that would not load. |
| `provision-failed` _word_ | The made-up community could not be created. _word_ says which step.                                            |
| `operator-failed` _word_  | The made-up ops operator could not be created. _word_ says which step.                                         |
| `hostname`                | A name that is not on `.localhost` was given. Refused.                                                         |
