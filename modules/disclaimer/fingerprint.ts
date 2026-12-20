/** SHA-256 of exactly what a person agrees to. Stored with each acceptance, so we can show which wording they saw. */
import { createHash } from "node:crypto";
import { DISCLAIMER } from "./text";

/** SHA-256 of exactly the wording a person agrees to. */
export function fingerprint(d: Pick<typeof DISCLAIMER, "version" | "checkbox" | "short" | "full"> = DISCLAIMER): string {
  return createHash("sha256").update(JSON.stringify({ version: d.version, checkbox: d.checkbox, short: d.short, full: d.full })).digest("hex");
}

/** The fingerprint of every version ever published. Add a line when you raise the version; never edit an old one. */
export const FINGERPRINTS: Record<number, string> = {
  1: "dfe0b99535e21512468324863eb91784b398d97e29e62fd8d323502102309302",
};
