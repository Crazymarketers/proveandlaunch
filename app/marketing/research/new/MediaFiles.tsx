/**
 * A research file picker: uploads each chosen file in parts, then follows it while it is checked (virus scan, type,
 * length) and looked at and listened to, and shows "What we saw and heard" once it is ready, so the person can see
 * what the personas will see before anything runs. A refused file says why. Files live in the wizard's state, so
 * going back a step keeps them; their names never leave the browser.
 */
"use client";
import { useEffect, useRef } from "react";
import { mediaEvidenceAction, mediaStatusAction } from "../actions";
import { kindOf, uploadMedia, type MediaKind } from "../upload-media";

/** One file in the wizard. */
export type FileRef = {
  key: string; name: string; kind: MediaKind; assetId: string | null; pct: number;
  status: "uploading" | "checking" | "ready" | "refused" | "failed"; error?: string;
  summary?: { title: string; snippet: string; problems: { at: string; severity: "high" | "medium" | "low"; message: string }[]; limits: string[]; complete: boolean };
};

const KIND_LABEL: Record<MediaKind, string> = { image: "picture", video: "video", audio: "sound file" };
const ACCEPT: Record<MediaKind, string> = { image: "image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif,image/avif", video: "video/mp4,video/quicktime,video/x-m4v,video/webm", audio: "audio/mpeg,audio/wav,audio/mp4,audio/x-m4a,audio/aac,audio/ogg,audio/flac,audio/webm" };
const LIMITS: Record<MediaKind, string> = { image: "PNG, JPEG, WebP, GIF, HEIC or AVIF, up to 10 MB", video: "MP4, MOV, M4V or WebM, up to 200 MB and 3 minutes", audio: "MP3, WAV, M4A, AAC, OGG or FLAC, up to 50 MB and 5 minutes" };

/** Files still on their way: the experiment can be saved, but not run, until they are ready. */
export const waiting = (fs: FileRef[]) => fs.some((f) => f.status === "uploading");
/** The ids to send with the experiment: uploaded files that weren't refused. */
export const usable = (fs: FileRef[]) => fs.flatMap((f) => (f.assetId && (f.status === "checking" || f.status === "ready") ? [f.assetId] : []));
/** A plain message for the first file that stops the experiment being saved, or null. */
export function fileProblem(fs: FileRef[]): string | null {
  const f = fs.find((x) => x.status === "uploading" || x.status === "refused" || x.status === "failed");
  if (!f) return null;
  return f.status === "uploading" ? `Wait for “${f.name}” to finish uploading.` : `“${f.name}” couldn’t be used. Remove it or upload another.`;
}

/**
 * Uploads the chosen files one after another into the wizard's list. It is not tied to the picker on screen: going back
 * a step in the middle must not leave a file "Uploading" for ever, so every file is followed to its end here.
 */
export async function addFiles(list: File[], o: { room: number; kinds: MediaKind[]; update: (fn: (fs: FileRef[]) => FileRef[]) => void }): Promise<void> {
  const patch = (key: string, p: Partial<FileRef>) => o.update((fs) => fs.map((f) => (f.key === key ? { ...f, ...p } : f)));
  for (const file of list.slice(0, Math.max(0, o.room))) {
    const kind = kindOf(file);
    const key = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const name = file.name.slice(0, 80);
    if (!kind || !o.kinds.includes(kind)) {
      o.update((fs) => [...fs, { key, name, kind: o.kinds[0], assetId: null, pct: 0, status: "failed", error: `Upload ${o.kinds.map((k) => `a ${KIND_LABEL[k]}`).join(" or ")}.` }]);
      continue;
    }
    o.update((fs) => [...fs, { key, name, kind, assetId: null, pct: 0, status: "uploading" }]);
    const r = await uploadMedia(file, kind, { onProgress: (pct) => patch(key, { pct }) });
    patch(key, r.ok ? { assetId: r.assetId, status: "checking", pct: 100 } : { status: "failed", error: r.error });
  }
}

const SLOW = "This is taking longer than usual. You can carry on, or remove it and upload it again.";

type Props = {
  id: string; label: string; help: string; files: FileRef[]; kinds: MediaKind[]; max: number; required?: boolean;
  /** Functional update, because uploads finish after the form has moved on. */
  update: (fn: (fs: FileRef[]) => FileRef[]) => void;
};

/** The picker, its list of files and what was found in each. */
export function MediaFiles({ id, label, help, files, kinds, max, required, update }: Props) {
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  // Follow files being checked until each is ready or refused (every 5 s, at most 10 minutes).
  const checking = files.filter((f) => f.status === "checking" && f.assetId).map((f) => f.assetId!).join(",");
  useEffect(() => {
    if (!checking) return;
    let tries = 0;
    const t = setInterval(async () => {
      if (++tries > 120) {
        clearInterval(t);
        // Said out loud, or the file would read "Looking and listening" for ever. It stays on the form: the check may still finish.
        update((fs) => fs.map((f) => (f.status === "checking" ? { ...f, error: SLOW } : f)));
        return;
      }
      const r = await mediaStatusAction(checking.split(",")).catch(() => null);
      if (!r?.ok || !live.current) return;
      for (const a of r.data) {
        if (a.status !== "ready" && a.status !== "refused") continue;
        const s = await mediaEvidenceAction(a.assetId).catch(() => null);
        update((fs) => fs.map((f) => (f.assetId !== a.assetId ? f : s?.ok ? { ...f, status: "ready", summary: s.data, error: undefined }
          : { ...f, status: a.status === "ready" ? "ready" : "refused", error: s && !s.ok ? s.error : undefined })));
      }
    }, 5000);
    return () => clearInterval(t);
  }, [checking, update]);

  // Removing only takes the file off this form: a saved draft or the brief may still use it. Files are cleared 90 days
  // after upload, and owners and leads can delete them from the research overview.
  const remove = (f: FileRef) => update((fs) => fs.filter((x) => x.key !== f.key));

  return (
    <div className="field">
      <label htmlFor={id}>{label}{!required && <span className="muted"> (optional)</span>}</label>
      {files.length < max && <input id={id} type="file" multiple={max - files.length > 1} accept={kinds.map((k) => ACCEPT[k]).join(",")} aria-describedby={`${id}-h`}
        onChange={(e) => { void addFiles([...(e.target.files ?? [])], { room: max - files.length, kinds, update }); e.target.value = ""; }} />}
      <span className="help" id={`${id}-h`}>{help} {kinds.map((k) => LIMITS[k]).join("; ")}.{max > 1 ? ` Up to ${max}.` : ""}</span>
      {files.length > 0 && <ul className="list panel" style={{ listStyle: "none", margin: 0, padding: 0 }} aria-live="polite">
        {files.map((f) => (
          <li key={f.key} className="li" style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}>
            <div className="row">
              <span className="grow" style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}><b>{f.name}</b></span>
              {f.status === "uploading" && <span className="tag">Uploading {f.pct}%</span>}
              {f.status === "checking" && <span className="tag">Looking and listening…</span>}
              {f.status === "ready" && <span className="tag ok">Ready</span>}
              {(f.status === "refused" || f.status === "failed") && <span className="tag alert">Not used</span>}
              <button type="button" className="btn ghost sm" onClick={() => remove(f)} disabled={f.status === "uploading"}>Remove<span className="sr-only"> {f.name}</span></button>
            </div>
            {f.status === "uploading" && <div className="bar thin" role="progressbar" aria-label={`Uploading ${f.name}`} aria-valuenow={f.pct} aria-valuemin={0} aria-valuemax={100}><span style={{ width: `${f.pct}%` }} /></div>}
            {f.status === "checking" && !f.error && <span className="small muted">We’re checking it and noting what it shows and says. This usually takes a minute or two; you can carry on.</span>}
            {f.error && <p className="ferr" role="alert">{f.error}</p>}
            {f.summary && <details>
              <summary className="small"><b>What we saw and heard</b></summary>
              <div className="stack s8" style={{ marginTop: 8 }}>
                <p className="small">{f.summary.snippet}</p>
                {f.summary.problems.length > 0 && <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>{f.summary.problems.map((p, n) => (
                  <li key={n}><span className={"tag" + (p.severity === "high" ? " alert" : "")}>{p.at || "Whole file"}</span> {p.message}</li>))}</ul>}
                {!f.summary.complete && <p className="small muted">Some of it couldn’t be checked{f.summary.limits.length ? `: ${f.summary.limits.join(" ")}` : "."}</p>}
              </div>
            </details>}
          </li>))}
      </ul>}
    </div>
  );
}
