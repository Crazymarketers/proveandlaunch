"use client";
/** Opens the browser's print dialog, where "Save as PDF" makes the file. */
export function PrintButton() {
  return <button type="button" className="btn lime" onClick={() => window.print()}>Save as PDF</button>;
}
