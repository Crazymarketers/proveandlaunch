/**
 * Which command undoes a credit the super admin just added. Separate from the screen so it can be tested: Undo once sent
 * an empty ledger id for a credit that was still waiting for a second person, and so could never work (finding F-039).
 */

/** What `adjustCredits` answers: a ledger line when the credit went in, or a request id when a second person must agree. */
export type CreditResult = { entryId?: unknown; pending?: unknown } | undefined;

/** A waiting credit has no ledger line to reverse, so its request is cancelled; a finished one is reversed by its line. */
export function undoCredit(data: CreditResult): { cancelRequest: string } | { reverseEntry: string } {
  return data?.pending ? { cancelRequest: String(data.pending) } : { reverseEntry: String(data?.entryId ?? "") };
}
