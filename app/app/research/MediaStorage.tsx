/**
 * Owner: the business's research files (pictures, video and sound the marketing team uploaded): storage used of the
 * plan's allowance and the date each file is deleted. Files keep no name, only their kind, size and dates. Owners can
 * delete any of them now (audited). A run already started has what it needs from the file; a draft that used it asks
 * for it again.
 */
import { num, when } from "@/shared/format";
import { DeleteFile } from "./DeleteFile";

/**
 * One stored research file as the storage list shows it (no content, only size, state and when it will be
 * deleted).
 */
export type StoredFile = { assetId: string; kind: "image" | "video" | "audio"; bytes: number; status: string; createdAt: Date; deleteAfter: Date };
const KIND = { image: "Picture", video: "Video", audio: "Sound file" } as const;
const size = (b: number) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(2)} GB` : b >= 1024 ** 2 ? `${(b / 1024 ** 2).toFixed(1)} MB` : `${num(Math.max(1, b / 1024))} KB`);
const date = (d: Date) => new Date(d).toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** The owner's research files and how much of the storage quota they use. */
export function MediaStorage({ files, quotaBytes }: { files: StoredFile[]; quotaBytes: number }) {
  const used = files.reduce((a, f) => a + f.bytes, 0);
  const share = Math.min(100, (used / quotaBytes) * 100);
  return (
    <section className="panel" aria-labelledby="files-h">
      <div className="panel-h row between"><h2 className="h2" id="files-h">Pictures, video and sound</h2><span className="small muted">{size(used)} of {size(quotaBytes)} used</span></div>
      <div className="pad stack s8">
        <div className={"bar" + (share >= 90 ? " alert" : "")} role="img" aria-label={`${Math.round(share)}% of research storage used`}><span style={{ width: `${Math.max(1, share)}%` }} /></div>
        <span className="small muted">Files your marketing team uploads for research. Each is deleted 90 days after it was last used; spoken brief answers are deleted as soon as they are written out.</span>
      </div>
      {files.length ? (
        <div className="list">
          {files.map((f) => (
            <div className="li" key={f.assetId}>
              <span className="grow"><b>{KIND[f.kind]} · {size(f.bytes)}</b><small>Uploaded {when(f.createdAt)} · deleted on {date(f.deleteAfter)}{f.status === "refused" ? " · not used: it didn’t pass our checks" : f.status !== "ready" ? " · still being checked" : ""}</small></span>
              <DeleteFile assetId={f.assetId} label={`${KIND[f.kind]} uploaded ${when(f.createdAt)}`} />
            </div>))}
        </div>
      ) : <div className="panel empty"><h2 className="h2">No files yet</h2><span className="small">Video and sound ads, product photos and demos your team uploads show here with their delete dates.</span></div>}
    </section>
  );
}
