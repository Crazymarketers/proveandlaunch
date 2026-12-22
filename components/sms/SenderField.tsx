/**
 * The sender name box on Send SMS and New campaign (client). Since 22 Dec 2026 a business sends from any name it
 * types, with no request or approval (owner; migration 0124), so this is a text box, with the names it registered or
 * used before offered as suggestions. The server says what to change if a name is refused (generic, another business's
 * protected name, badly formed); this box only explains the rule and that networks may still change unknown names.
 */
"use client";

/** A name the business registered before (Sender IDs), offered as a suggestion. */
export type SenderSuggestion = { sender: string; country: string };

/** The country a typed name is for: the registered name's own country, else Nigeria (where every business can send). */
export function senderCountry(sender: string, suggestions: readonly SenderSuggestion[]): string {
  return suggestions.find((s) => s.sender.toLowerCase() === sender.trim().toLowerCase())?.country ?? "NG";
}

/** Renders the labelled text box with its suggestions and hint. */
export function SenderField({ id, value, onChange, suggestions, invalid }: {
  id: string; value: string; onChange: (v: string) => void; suggestions: readonly SenderSuggestion[]; invalid?: boolean;
}) {
  const listId = `${id}-list`;
  return (
    <div className="field"><label htmlFor={id}>Sender name</label>
      <input id={id} name="sender" className="input" maxLength={15} autoComplete="off" list={suggestions.length ? listId : undefined}
        value={value} onChange={(e) => onChange(e.target.value)} aria-describedby={`${id}-h`} aria-invalid={invalid || undefined} />
      {suggestions.length > 0 && <datalist id={listId}>{suggestions.map((s) => <option key={s.sender + s.country} value={s.sender} />)}</datalist>}
      <small className="muted" id={`${id}-h`}>Your business or brand name, up to 11 letters, or one of your own numbers. Some networks change names they don’t know.</small>
    </div>
  );
}
