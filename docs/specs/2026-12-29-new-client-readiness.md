# Spec: A new client's first day

Slug: new-client-readiness
Status: draft
Architecture refs: §10.2, §10.3, §14; ADR 0014 point 4
Roadmap row: the four faults `day-one-proof` left open (26 December 2026)

## Problem

The staging proof of 26 December left four faults that a new client would meet. Reading the code behind the first one showed why it happens, and that it is wider than it looked.

1. **A new client is never asked to pay.** The ops console creates a client with no billing record. Core reads that as "pays by invoice" (ADR 0014), so the client is never offered a plan and never stopped. To make them pay by card, someone must run a command on AWS (`billing-admin mode`), which also writes the client's short name into AWS's logs. The fault seen on staging, that a special price can't be set for such a client, is one result of this.
2. **A client without a plan sees the wrong things.** The menu lists modules their plan doesn't have, and the Dashboard tells the owner to "ask your administrator".
3. **While a community is suspended or read-only, many screens still show their save buttons.** A refused save then says only "Could not save. Try again.", though trying again can't work. The newer screens (Records, Volunteers, Membership, the shop, the Events and Notice forms) already do this properly. The older ones don't.
4. **The Dashboard says "happening at Community Hub"** and not the parish's name.

## Scope

In: the four faults, in the ops console, its service routes and the parish admin.

Out: changing prices, plans, trials or the setup fee; asking existing clients to change how they pay; emails about it; the app and the public website, which a suspension already covers; new upgrade prompts for a client who has a plan.

## Behaviour

### 1. How a client pays, in the ops console

- **Creating a new client** gains a required question, "How will this client pay?": **By card** or **By invoice**. By card is chosen at first, as every client pays by card at launch (ADR 0014, B5). Adding a parish to an existing client doesn't ask.
- **The organisation page's Billing panel** always says how the client pays. For a client with no record it says "By invoice (not set yet)". An operator who may edit billing gets **Change how they pay**, with a ticket reference and a passkey, as the other billing actions have.
- The dialog says what will happen:
  - **To card:** "Until this client chooses a plan and pays, their staff can see everything but can't change anything. The setup fee is charged with the first payment. If they have paid it already, or it is waived, set that here before they pay."
  - **To invoice:** "This client keeps working without paying by card. You set their plan and modules here, and send the invoices yourself."
- It is refused, with the reason, when:
  - the client has a live card subscription (to invoice): cancel it in Stripe first;
  - special pricing or a price move is open: cancel or end it first;
  - nothing would change.
- Once the client pays by card, **Set special pricing**, the setup fee actions and the rest appear, as they do today. A client with no plan yet can only get special pricing after a plan is set for them in Modules, which is today's rule. The panel says so instead of leaving the button out without a word.
- The AWS command stays for a new environment and for proofs.

### 2. A client without a plan

A community has no plan when it is entitled to nothing at all.

- The menu shows Dashboard, Settings, Users & Roles, the account's own pages and Help & Support if it is on. It lists no module. A client with a plan sees the same menu as today, upgrade prompts included.
- The Dashboard shows one panel instead of an empty page:
  - someone who can manage billing, when the client pays by card: "Choose a plan to start using Community Hub", with a button to Settings, General;
  - someone who can manage billing, when the client pays by invoice: "Your plan isn't set up yet. Contact Community Hub support.";
  - anyone else: "Your organisation has no plan yet. Ask an organisation owner."
- Opening a module's address directly still shows today's upgrade prompt.

### 3. Suspended or read-only

One rule on every screen of the parish admin:

- When the community is suspended, or billing makes it read-only, the buttons that change something are not shown. Viewing, searching, exporting and printing stay. The notice at the top of the page already says why.
- If it starts while a form is open, what was typed stays, and the message says "This community is suspended, so nothing was changed." or, for billing, "Your subscription is read-only, so nothing was changed.", in place of "Try again".
- Not covered, because they aren't the community's: your own profile and Security, signing in, billing itself, and Help & Support (which has its own rule).
- Billing states: `read_only` and `none` hide the buttons, as on the newer screens. `retrying` and `grace` don't.

The screens to change: Bulletins, Notice Board (list and view), Events (list, view and RSVPs), Mass Times, Forms (list, builder, settings), Enquiries, All Contacts and a contact's page, Family Records with children, status and emergency contacts, Life events, Certifications, Groups, Broadcast Messages, Giving (campaigns, donations, settings), Users & Roles and invitations, General Settings, the website and app pages (mobile home, Parish Hub), Module Toggles.

### 4. The Dashboard's greeting

"Welcome back. Here's what's happening at <parish name>." While the name is loading, or if it can't be read, it says "Welcome back."

## Data

No new table or column. `platform.billing_accounts.mode` (internal) is written by the console as well as by the command.

Migration 0079 adds two kinds of operator event, `billing_to_card` and `billing_to_invoice`, to the checks on `identity.operator_events` (the list of kinds, the ones that need a ticket and the ones that name an organisation). An event holds the operator, the organisation and the ticket reference, and nothing personal about the client. A client's first mode is part of `community_create` and has no event of its own.

## Rules touched

- Entitlement keys and tenant permissions: none new. The hidden buttons are a courtesy: the service refuses the write as it does today.
- Console permission: editing billing, the one the setup fee uses. Creating a client keeps its own permission, which now also sets how a new client pays.
- Rule 5: no name, address or short name in a URL or a log.

## Contracts

- `opsCommunityCreateBody`: `billingMode` (`self_serve` or `invoiced`), required for a new organisation and refused for an existing one.
- New `POST /v1/ops/billing/organisations/mode/set`: organisation, mode, ticket reference, passkey. Answers 200 with the mode and state, 404, or 409 with `live_subscription`, `open_change` or `unchanged`.
- `POST /v1/ops/billing/organisations/get` answers for a client with no record too, so that the panel can say how they pay.
- No change to a tenant route.

## Risks

- **A working client is made read-only by mistake.** Changing to card does that until they pay. The dialog says it in words, asks for a ticket and a passkey, and the change back is the same button.
- **Money taken twice.** Changing to invoice is refused while a subscription is live, so nobody is charged by card and by invoice.
- **Two operators at once, or a payment arriving at that moment.** The change locks the billing row and checks again under the lock. A client with no row gets one in the same statement.
- **A button hidden that should show.** The rule uses the same two answers as the newer screens. While billing is still loading, buttons follow today's behaviour on each screen.
- **A create that is retried** sets the mode again to the same value. It never changes the mode of a client that already has a record.

## Laravel parity

- **Dashboard greeting:** Laravel says "at Community Hub" for every parish. Changed to the parish's name (found wanting on staging, 26 December).
- **Menu:** the same items and order for a client with a plan.
- Laravel has no suspension, read-only state or ops console. Nothing is dropped.

## Out-of-band

No legal sign-off, subprocessor, AWS resource or cost. ADR 0014 point 4 gets a dated line: the console is now where an operator chooses the mode, and a new client's mode is asked for. A missing record still means invoiced.
