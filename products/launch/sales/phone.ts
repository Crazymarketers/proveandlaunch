/** "+1 (512) 555-0142" → "+15125550142". Ten digits are taken as a US number; other numbers need their leading +. */
export function toE164(v: string | null | undefined): string | null {
  const d = String(v ?? "").replace(/\D/g, "");
  if (d.length === 10) return `+1${d}`;
  if (d.length === 11 && d.startsWith("1")) return `+${d}`;
  return d.length >= 8 && d.length <= 15 && String(v).trim().startsWith("+") ? `+${d}` : null;
}
