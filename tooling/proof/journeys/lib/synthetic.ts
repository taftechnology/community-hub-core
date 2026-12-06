// Made-up people for the journeys. Nothing here is a real person, a real address or a real
// number. Every name carries the run id, so a re-run never meets the last run's rows.

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function contactNames(runId: string): { given: string; family: string } {
  return { given: "Proofadult", family: `Proof${capital(runId)}` };
}

export function guardianNames(runId: string): { given: string; family: string } {
  return { given: "Proofguardian", family: `Proof${capital(runId)}` };
}

export function minorNames(runId: string): { given: string; family: string } {
  return { given: "Proofchild", family: `Proof${capital(runId)}` };
}

export function householdLabels(runId: string): { main: string; spare: string } {
  return { main: `Proof household ${runId}`, spare: `Proof spare household ${runId}` };
}

export function massTimesText(runId: string): string {
  return `Proof Mass times ${runId}: Sunday morning`;
}

/** Eight years before `now`, as the date field takes it. Always a valid date under 18. */
export function minorBirthDate(now: Date = new Date()): string {
  const year = now.getFullYear() - 8;
  const month = String(now.getMonth() + 1).padStart(2, "0");
  // The 28th exists in every month, so there is no 29 February to fall off.
  return `${String(year)}-${month}-28`;
}

export interface EmergencyContact {
  name: string;
  relationship: "Friend" | "Neighbour";
  phone: string;
}

/** The numbers are in the range set aside for fiction. */
export function emergencyContacts(): [EmergencyContact, EmergencyContact] {
  return [
    { name: "Proof Friend One", relationship: "Friend", phone: "0491 570 156" },
    { name: "Proof Neighbour Two", relationship: "Neighbour", phone: "0491 570 157" },
  ];
}
