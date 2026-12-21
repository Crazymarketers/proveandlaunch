import { describe, it, expect } from "vitest";
import { undoCredit } from "@/app/console/businesses/[id]/undo-credit";

/** Undo on a credit once always reversed a ledger line, even when a second person had yet to agree and no line existed (F-039). */
describe("undoing a credit", () => {
  it("cancels the request while it waits for a second person", () => {
    expect(undoCredit({ pending: "12" })).toEqual({ cancelRequest: "12" });
  });
  it("reverses the ledger line once the credit went in", () => {
    expect(undoCredit({ entryId: "88" })).toEqual({ reverseEntry: "88" });
  });
});
