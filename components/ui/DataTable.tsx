/**
 * A plain design table: columns with header and cell renderers.
 */

import type { ReactNode } from "react";
/** One table column. */
export type Column<T> = { key: string; header: ReactNode; cell: (row: T) => ReactNode; className?: string; num?: boolean };
/** Design `.tbl-wrap` + `.tbl`. The wrapper scrolls sideways inside its box at phone width. */
export function DataTable<T>({ columns, rows, rowKey, caption, empty }: {
  columns: Column<T>[]; rows: T[]; rowKey: (row: T) => string; caption: string; empty?: ReactNode;
}) {
  if (!rows.length && empty) return <>{empty}</>;
  return (
    <div className="tbl-wrap" role="region" aria-label={caption} tabIndex={0}>
      <table className="tbl">
        <caption className="sr-only">{caption}</caption>
        <thead><tr>{columns.map((c) => <th key={c.key} scope="col" className={[c.className, c.num && "num"].filter(Boolean).join(" ") || undefined}>{c.header}</th>)}</tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={rowKey(r)}>{columns.map((c) => <td key={c.key} className={[c.className, c.num && "num"].filter(Boolean).join(" ") || undefined}>{c.cell(r)}</td>)}</tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
