/**
 * Reads phone numbers from a file the person chose, in the browser, so a list of a million numbers is never uploaded
 * whole (BetaSMS spec: "upload address book from xlsx, csv, txt"). CSV and text files are read as text; an Excel
 * workbook (.xlsx) is opened here with the browser's own unzip (DecompressionStream), so no spreadsheet library is
 * added (shared rules 7 and 9: no new client library when the platform can do the job).
 *
 * Only the first sheet of a workbook is read, and only cells that look like phone numbers are kept, in order. Excel
 * drops the leading 0 of a number typed as a number (0803… becomes 803…), so a 10-digit number starting 7, 8 or 9
 * gets its 0 back. The old binary .xls format isn't read: the person is asked to save it as .xlsx or CSV.
 */
import { numbersInText } from "@/products/messaging/messaging/numbers";

/** Largest file read (a million numbers in CSV is about 15 MB; workbooks are smaller). */
export const NUMBERS_FILE_MAX_BYTES = 40 * 1024 * 1024;

/** Most bytes one file inside a workbook may unzip to (finding S-247): a hostile file can't fill the tab's memory. */
const UNZIPPED_MAX_BYTES = 200 * 1024 * 1024;
/** The plain-words error for any workbook that can't be read. */
const UNREADABLE = "That file isn’t a readable Excel workbook. Save it as .xlsx or CSV and try again.";

/** What came out of a file. */
export type NumbersFile = { name: string; numbers: string[] };

/** Reads a .xlsx, .csv or .txt file into a list of phone-number-like strings; throws a plain-words Error otherwise. */
export async function readNumbersFile(f: File): Promise<NumbersFile> {
  if (f.size > NUMBERS_FILE_MAX_BYTES) throw new Error("That file is over 40 MB. Split it, or keep only the phone number column.");
  const lower = f.name.toLowerCase();
  if (lower.endsWith(".xls")) throw new Error("Old Excel files (.xls) can’t be read here. Save it as .xlsx or CSV and choose it again.");
  if (lower.endsWith(".xlsx")) {
    try { return { name: f.name, numbers: await xlsxNumbers(new Uint8Array(await f.arrayBuffer())) }; }
    catch (e) { throw new Error(e instanceof Error && /Save it as|over 200 MB|compression/.test(e.message) ? e.message : UNREADABLE); }
  }
  return { name: f.name, numbers: numbersInText(await f.text()) };
}

/** The files inside a zip, by name: their compression method and where their data starts. */
function zipEntries(b: Uint8Array): Map<string, { method: number; offset: number; size: number }> {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  // The end-of-directory record is in the last 64 KB + 22 bytes (it may end with a comment).
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65_557); i--) if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error(UNREADABLE);
  const count = v.getUint16(eocd + 10, true);
  let p = v.getUint32(eocd + 16, true);
  const out = new Map<string, { method: number; offset: number; size: number }>();
  const dec = new TextDecoder();
  for (let i = 0; i < count && p + 46 <= b.length; i++) {
    if (v.getUint32(p, true) !== 0x02014b50) break;
    const method = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true);
    const nameLen = v.getUint16(p + 28, true), extra = v.getUint16(p + 30, true), comment = v.getUint16(p + 32, true);
    const local = v.getUint32(p + 42, true);
    const name = dec.decode(b.subarray(p + 46, p + 46 + nameLen));
    // The data starts after the local header, whose name and extra lengths can differ from the directory's. Offsets
    // come from the file, so each is checked against its length before it is read.
    if (local + 30 > b.length) throw new Error(UNREADABLE);
    const offset = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
    if (offset + size > b.length) throw new Error(UNREADABLE);
    out.set(name, { method, offset, size });
    p += 46 + nameLen + extra + comment;
  }
  return out;
}

/** One file from the zip as text (stored or deflated, the two methods Excel uses). */
async function unzipText(b: Uint8Array, e: { method: number; offset: number; size: number }): Promise<string> {
  const data = b.slice(e.offset, e.offset + e.size);
  if (e.method === 0) return new TextDecoder().decode(data);
  if (e.method !== 8) throw new Error("That workbook uses a compression we can’t read. Save it as CSV and try again.");
  const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    // Stops a zip bomb as it unpacks, before it takes the tab's memory (finding S-247).
    if (total > UNZIPPED_MAX_BYTES) { await reader.cancel(); throw new Error("That workbook unpacks to over 200 MB. Save the phone number column as CSV and try again."); }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { all.set(c, at); at += c.length; }
  return new TextDecoder().decode(all);
}

/** Undoes the five XML escapes Excel writes. */
const unescapeXml = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** Phone numbers from the first sheet of a workbook, in cell order. */
async function xlsxNumbers(b: Uint8Array): Promise<string[]> {
  const files = zipEntries(b);
  const sheetName = [...files.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort((a, c) => Number(a.match(/\d+/)![0]) - Number(c.match(/\d+/)![0]))[0];
  if (!sheetName) throw new Error("That workbook has no sheet we can read. Save it as CSV and try again.");
  const shared: string[] = [];
  const ss = files.get("xl/sharedStrings.xml");
  if (ss) for (const m of (await unzipText(b, ss)).matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(unescapeXml([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join("")));
  const sheet = await unzipText(b, files.get(sheetName)!);
  const out: string[] = [];
  for (const c of sheet.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
    const type = /\bt="(\w+)"/.exec(c[1])?.[1];
    let value: string;
    if (type === "s") value = shared[Number(/<v>(\d+)<\/v>/.exec(c[2])?.[1] ?? -1)] ?? "";
    else if (type === "inlineStr") value = unescapeXml([...c[2].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join(""));
    else {
      const raw = /<v>([^<]*)<\/v>/.exec(c[2])?.[1] ?? "";
      // Numbers can come back as 2.34803E+12; whole numbers are written out in full.
      const num = Number(raw);
      value = Number.isFinite(num) && Number.isInteger(num) ? num.toFixed(0) : raw;
      if (/^[789]\d{9}$/.test(value)) value = "0" + value;   // Excel dropped the leading 0 of a local number
    }
    out.push(...numbersInText(value));
  }
  return out;
}
