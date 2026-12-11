/**
 * Settings → Branding → "Logo": the owner's logo upload. One logo per business (business.branding, migration 0068),
 * used on the customer preview here and in the branded app. Presentational only: SettingsView does the upload and removal,
 * and the server checks the file's bytes (PNG, JPEG or WebP, 100 KB at most), never its name or type.
 */
export const LOGO_MAX_KB = 100;

/** Logo picker with preview and remove. The image is checked and resized on the server; this only picks the file. */
export function LogoField({ logo, name, pending, error, onPick, onRemove }: {
  /** The current logo as a data: URL from our own server, or null. */
  logo: string | null;
  /** The business name, for the logo's alt text. */
  name: string;
  pending: boolean;
  error: string;
  onPick: (f: File | undefined) => void;
  onRemove: () => void;
}) {
  return (
    <div className="field">
      <label htmlFor="slf">Logo</label>
      {logo && (
        <div className="row" style={{ gap: 12 }}>
          {/* eslint-disable-next-line @next/next/no-img-element -- a data URL from our own server, no optimisation needed */}
          <img src={logo} alt={`${name} logo`} style={{ maxHeight: 40, maxWidth: 160 }} />
          <button type="button" className="btn ghost sm" onClick={onRemove} disabled={pending}>Remove logo</button>
        </div>
      )}
      <input id="slf" type="file" accept="image/png,image/jpeg,image/webp" className="input" disabled={pending}
        onChange={(e) => onPick(e.target.files?.[0])} aria-invalid={!!error} aria-describedby={error ? "slfx" : "slfh"} />
      {error ? <p className="ferr" id="slfx" role="alert">{error}</p>
        : <span className="small muted" id="slfh">PNG, JPEG or WebP, {LOGO_MAX_KB} KB at most. It uploads as soon as you choose it.</span>}
    </div>
  );
}
