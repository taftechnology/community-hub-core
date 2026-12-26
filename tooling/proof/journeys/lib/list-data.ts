// The made-up names and addresses of the list-email journey. Every address is on the run's own
// proof inbox domain, so nothing is ever sent anywhere else.

export interface Reader {
  given: string;
  family: string;
  email: string;
}

export function listData(tryId: string, journeyEmail: string) {
  const domain = journeyEmail.slice(journeyEmail.indexOf("@") + 1);
  const family = `Proof${tryId.charAt(0).toUpperCase()}${tryId.slice(1)}`;
  const reader = (given: string, key: string): Reader => ({
    given,
    family,
    email: `proof-list-${key}-${tryId}@${domain}`,
  });
  return {
    group: `Proof list group ${tryId}`,
    /** In the group. Unsubscribes with the announcement's link. */
    leaver: reader("Listleaver", "a"),
    /** In the group. Still gets the first broadcast, and unsubscribes with its link. */
    stayer: reader("Liststayer", "b"),
    /** Not a contact until the newsletter is confirmed. */
    joiner: reader("Listjoiner", "n"),
    /** A notice title holds 30 characters at most. */
    notice: `List notice ${tryId}`,
    noticeBody: `Proof list notice body ${tryId}.`,
    broadcast: `List broadcast ${tryId}`,
    followUp: `List follow-up ${tryId}`,
    message: `Proof list message ${tryId}.`,
  };
}
