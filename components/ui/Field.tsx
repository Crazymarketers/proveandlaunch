/** Design `.field`: a visible label on every input, optional help line and inline error. */
import { useId, type ReactNode } from "react";

/** A form field with a visible label, optional help line and inline error, wired with aria attributes. */
export function Field({ label, help, error, children, id }: {
  label: string; help?: ReactNode; error?: string; id?: string;
  children: (p: { id: string; "aria-invalid": boolean; "aria-describedby"?: string }) => ReactNode;
}) {
  const auto = useId();
  const fid = id ?? auto;
  const describedBy = [help && `${fid}-h`, error && `${fid}-e`].filter(Boolean).join(" ") || undefined;
  return (
    <div className="field">
      <label htmlFor={fid}>{label}</label>
      {children({ id: fid, "aria-invalid": !!error, "aria-describedby": describedBy })}
      {help && <span className="help" id={`${fid}-h`}>{help}</span>}
      {error && <p className="ferr" id={`${fid}-e`} role="alert">{error}</p>}
    </div>
  );
}
