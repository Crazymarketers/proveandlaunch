/**
 * The results page's export button. A tiny client component because only the browser can open the print
 * dialog; the export itself is audited on the server when the print view loads.
 */
"use client";
/** Opens the browser's print dialog, where "Save as PDF" makes the file. */
export function PrintButton() {
  return <button type="button" className="btn lime" onClick={() => window.print()}>Save as PDF</button>;
}
