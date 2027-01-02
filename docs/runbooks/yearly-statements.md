# Yearly statements

After 30 June staff email every donor their statement for the year with one press, in Donations under "Yearly statements". A timer in the regional service sends them in the background. The design is in [ADR 0057](../adr/0057-statements-for-all-donors.md).

## A run that seems to stand still

The screen says so when a run waits for the daily email limit. Otherwise look here, in this order.

| Cause                                                                           | What happens                                                                                                                    |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Half of the mail service's 24-hour limit is used                                | It goes on when emails from the day before drop out of the count. Broadcasts wait as well. Sign-in codes and receipts still go  |
| The mail service refused to take one, or gave no clear answer                   | All statements pause for 15 minutes, in every community, and then go on. The log says `giving_statements_paused`                |
| The parish is suspended, read-only, or without Giving or contacts in its plan   | It goes on when that is over                                                                                                    |
| The parish's legal name was removed from Giving settings                        | It goes on when staff enter it                                                                                                  |
| One donor's statement can't be made                                             | It goes behind the others and is tried again. The log says `giving_statement_failed` with the class of the error, once a minute |
| The service has no mail settings (`MAIL_FROM_ADDRESS`, `SES_CONFIGURATION_SET`) | The timer doesn't start, and a run can't be started                                                                             |

A run ends by itself after 14 days. The donors who are left are "To email" again, and staff can start a new run.

The logs hold error classes only, never a donor or an address. Each statement sent is an audit event, `giving.statement.sent`, with the ids.

## Stop it

Staff press **Stop** on the same screen. What hasn't gone is held back. An email that is on its way can't be taken back.

There is no switch for the statements alone. If they have to stop in every community, set the service to zero tasks: the whole service is then off.

## "May have been sent"

The mail service gave no clear answer, or the service stopped between sending and writing it down. Nothing is sent again by itself. Staff ask the donor, or look for a reply, and then choose "Mark as sent" or "Send again".

After an outage there can be several. The mail service's own figures say how many emails it took in that time, not for whom.

## Before July

- Read the mail service's 24-hour limit ([production email](production-email.md)). Half of it is for statements and broadcasts together, for all parishes. With a limit of 50,000, for example, that is 25,000 emails a day.
- Statements are due in the same weeks in every parish. Count the donors of all of them, and ask for a higher limit in good time.
