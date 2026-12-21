/**
 * Writes a plain PDF of text lines with no PDF library (shared rules 7 and 9). The BetaSMS spec asks for reports in
 * PDF; a PDF here is a printable summary (totals, by status, by network, by day, then the first messages), not a
 * dump of every message, which belongs in Excel or CSV.
 *
 * Built from the PDF 1.4 basics: A4 landscape pages of fixed lines in the standard fonts (Helvetica for headings,
 * Courier so tables line up), so no font is embedded. The standard fonts only hold Latin-1 (WinAnsi); any other
 * character is shown as "?". Text is escaped, so nothing a business typed can change the file's structure.
 */

/** One line: text, and whether it is a heading. */
export type PdfLine = { text: string; heading?: boolean };

const W = 842, H = 595, MARGIN = 40, BODY = 9, HEAD = 14, LEAD = 12;

/** Latin-1 only, PDF string escapes, one line, at most 180 characters (the width of a landscape page in Courier 9). */
function str(s: string): string {
  const latin = s.replace(/[\r\n\t]+/g, " ").replace(/[^\x20-\x7e\xa0-\xff]/g, "?").slice(0, 180);
  return latin.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/** A PDF of the lines, paginated, with a footer line on each page ("<footer> · page n of m"). */
export function pdf(lines: PdfLine[], footer: string): Uint8Array {
  const per = Math.floor((H - 2 * MARGIN - 20) / LEAD);
  const pages: PdfLine[][] = [];
  for (let i = 0; i < lines.length || pages.length === 0; i += per) pages.push(lines.slice(i, i + per));
  const objs: string[] = [];
  const add = (s: string) => { objs.push(s); return objs.length; };
  const catalog = add(""), pagesObj = add(""), helv = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"),
    cour = add("<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>");
  const kids: number[] = [];
  pages.forEach((pg, i) => {
    let y = H - MARGIN, body = "";
    for (const l of pg) {
      body += `BT /${l.heading ? "F1" : "F2"} ${l.heading ? HEAD : BODY} Tf ${MARGIN} ${y} Td (${str(l.text)}) Tj ET\n`;
      y -= l.heading ? LEAD + 6 : LEAD;
    }
    body += `BT /F2 8 Tf ${MARGIN} ${MARGIN / 2} Td (${str(`${footer} · page ${i + 1} of ${pages.length}`)}) Tj ET\n`;
    const stream = add(`<< /Length ${latin1Length(body)} >>\nstream\n${body}endstream`);
    kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${helv} 0 R /F2 ${cour} 0 R >> >> /Contents ${stream} 0 R >>`));
  });
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  let out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(latin1Length(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = latin1Length(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  // Every character is already Latin-1 (str() replaced the rest), so one byte each.
  return Uint8Array.from(out, (ch) => ch.charCodeAt(0) & 0xff);
}

const latin1Length = (s: string) => s.length;

/** A table as fixed-width lines: each column padded to its widest cell (capped), header then a rule. */
export function table(header: string[], rows: (string | number)[][], max = 28): PdfLine[] {
  const cells = [header, ...rows.map((r) => r.map(String))].map((r) => r.map((c) => (c.length > max ? c.slice(0, max - 1) + "~" : c)));
  const widths = header.map((_, i) => Math.max(...cells.map((r) => (r[i] ?? "").length)));
  const fmt = (r: string[]) => r.map((c, i) => (c ?? "").padEnd(widths[i])).join("  ");
  return [{ text: fmt(cells[0]) }, { text: widths.map((w) => "-".repeat(w)).join("  ") }, ...cells.slice(1).map((r) => ({ text: fmt(r) }))];
}

/** The content type for a .pdf download. */
export const PDF_TYPE = "application/pdf";
