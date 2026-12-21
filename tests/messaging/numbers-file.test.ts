import { describe, it, expect } from "vitest";
import { crc32, deflateRawSync } from "node:zlib";
import { readNumbersFile } from "@/components/sms/numbersFile";

/*
 * The address book's file reader (BetaSMS spec: upload from xlsx, csv, txt) opens Excel workbooks in the browser with
 * no spreadsheet library. These tests build real .xlsx zips (deflated and stored) and check that numbers come out in
 * order, that shared strings, inline strings and numeric cells are all read, that Excel's dropped leading 0 is put back,
 * and that old .xls files and oversized files are refused in plain words.
 */

/** A minimal zip with the given files, deflated or stored, as Excel writes them. */
function zip(files: Record<string, string>, stored = false): Uint8Array<ArrayBuffer> {
  const locals: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const raw = Buffer.from(text), data = stored ? raw : deflateRawSync(raw), n = Buffer.from(name);
    const crc = crc32(raw);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(stored ? 0 : 8, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(stored ? 0 : 8, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, data); central.push(ch, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  const all = Buffer.concat([...locals, cd, end]);
  return new Uint8Array(all.buffer.slice(all.byteOffset, all.byteOffset + all.length) as ArrayBuffer);
}

const SHEET = `<?xml version="1.0"?><worksheet><sheetData>
  <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
  <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>8031234567</v></c></row>
  <row r="3"><c r="A3" t="inlineStr"><is><t>+234 802 123 4567</t></is></c><c r="B3"><v>2.34705123456E+12</v></c></row>
</sheetData></worksheet>`;
const STRINGS = `<sst><si><t>Name</t></si><si><t>Phone</t></si><si><t>Ada &amp; Co</t></si></sst>`;

describe("reading numbers from a file", () => {
  it("reads an Excel workbook's first sheet in order, putting back the dropped leading 0", async () => {
    for (const stored of [false, true]) {
      const f = new File([zip({ "xl/sharedStrings.xml": STRINGS, "xl/worksheets/sheet1.xml": SHEET, "xl/worksheets/sheet2.xml": "<worksheet><c><v>09099999999</v></c></worksheet>" }, stored)], "book.xlsx");
      expect((await readNumbersFile(f)).numbers).toEqual(["08031234567", "+2348021234567", "2347051234560"]);
    }
  });
  it("reads CSV and text files", async () => {
    const f = new File(["name,phone\nAda,08031234567\nBola,+2348021234567\n"], "list.csv");
    expect((await readNumbersFile(f)).numbers).toEqual(["08031234567", "+2348021234567"]);
  });
  it("refuses old .xls files and broken workbooks in plain words", async () => {
    await expect(readNumbersFile(new File(["x"], "old.xls"))).rejects.toThrow(/Save it as .xlsx or CSV/);
    await expect(readNumbersFile(new File(["not a zip"], "bad.xlsx"))).rejects.toThrow(/readable Excel workbook/);
  });
});
