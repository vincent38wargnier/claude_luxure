import { useEffect, useRef, useState } from "react";
import type { SavedDraft } from "../../types";

/** Fallback paper when the conversation has no post-it color yet. */
const DEFAULT_COLOR = "#F5DE7A";

/** Stable small tilt per draft (-2°..+2°): a column of notes reads as paper
 * stuck on by hand, not a list of identical chips. */
function tiltFor(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) {
    h = (h * 31 + id.charCodeAt(i)) | 0;
  }
  return (Math.abs(h) % 5) - 2;
}

function savedAgo(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

interface DraftNoteProps {
  draft: SavedDraft;
  color: string;
  onLoad: (draft: SavedDraft) => void;
  onDelete: (draftId: string) => void;
}

function DraftNote({ draft, color, onLoad, onDelete }: DraftNoteProps) {
  // Deleting throws the text and images away, so it takes a second click.
  const [armed, setArmed] = useState(false);
  const disarmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (disarmTimer.current) clearTimeout(disarmTimer.current);
    },
    []
  );

  const images = draft.images ?? [];
  const preview = draft.text.replace(/\s+/g, " ").trim();
  const imagesLabel =
    images.length === 0
      ? ""
      : `${images.length} image${images.length === 1 ? "" : "s"}`;
  // Only a note saved a moment ago flies in — not every note on a tab switch.
  const fresh = Date.now() - draft.createdAt < 2500;
  const tooltip = [
    preview.length > 400 ? `${preview.slice(0, 400)}…` : preview,
    [imagesLabel, `saved ${savedAgo(draft.createdAt)}`].filter(Boolean).join(" · "),
    "Click to load it back into the composer.",
  ]
    .filter(Boolean)
    .join("\n\n");

  const handleDelete = () => {
    if (armed) {
      onDelete(draft.id);
      return;
    }
    setArmed(true);
    if (disarmTimer.current) clearTimeout(disarmTimer.current);
    disarmTimer.current = setTimeout(() => setArmed(false), 3000);
  };

  return (
    <div
      role="listitem"
      className={`draft-note ${fresh ? "draft-note-fresh" : ""}`}
      style={{
        backgroundColor: color,
        ["--postit-rot" as string]: `${tiltFor(draft.id)}deg`,
      }}
      onMouseLeave={() => setArmed(false)}
    >
      <button
        type="button"
        className="draft-note-body"
        onClick={() => onLoad(draft)}
        title={tooltip}
        aria-label={`Load saved draft: ${preview.slice(0, 80) || imagesLabel}${
          preview && imagesLabel ? `, with ${imagesLabel}` : ""
        }`}
      >
        {preview ? (
          <span
            className={`draft-note-text ${images.length > 0 ? "draft-note-text-short" : ""}`}
          >
            {preview}
          </span>
        ) : (
          <span className="draft-note-text draft-note-empty">{imagesLabel}</span>
        )}
        {images.length > 0 && (
          <span className="draft-note-images" aria-hidden="true">
            {images.slice(0, 3).map((src, i) => (
              <img key={i} src={src} alt="" />
            ))}
            {images.length > 3 && (
              <span className="draft-note-more">+{images.length - 3}</span>
            )}
          </span>
        )}
      </button>
      <button
        type="button"
        className={`draft-note-delete ${armed ? "is-armed" : ""}`}
        onClick={handleDelete}
        title={armed ? "Click again to delete this draft" : "Delete draft"}
        aria-label={armed ? "Confirm: delete this draft" : "Delete draft"}
      >
        {armed ? "Delete?" : "×"}
      </button>
    </div>
  );
}

interface DraftPostItsProps {
  /** Oldest first — the newest note sits at the bottom, next to the composer. */
  drafts: SavedDraft[];
  /** The conversation's post-it color, so its notes visibly belong to it. */
  color?: string;
  onLoad: (draft: SavedDraft) => void;
  onDelete: (draftId: string) => void;
}

/**
 * Saved drafts as small sticky notes on the right of the transcript, just
 * above the composer. Clicking a note loads its text and images back into the
 * composer; × (twice) throws it away.
 */
export default function DraftPostIts({
  drafts,
  color,
  onLoad,
  onDelete,
}: DraftPostItsProps) {
  const shelfRef = useRef<HTMLDivElement>(null);
  // A long column scrolls instead of covering the transcript; keep the newest
  // note (bottom) in view when one is added.
  const crowded = drafts.length > 4;
  useEffect(() => {
    const el = shelfRef.current;
    if (el && crowded) el.scrollTop = el.scrollHeight;
  }, [drafts.length, crowded]);

  return (
    <div
      ref={shelfRef}
      className={`draft-shelf ${crowded ? "is-crowded" : ""}`}
      role="list"
      aria-label={`Saved drafts (${drafts.length})`}
    >
      {drafts.map((d) => (
        <DraftNote
          key={d.id}
          draft={d}
          color={color || DEFAULT_COLOR}
          onLoad={onLoad}
          onDelete={onDelete}
        />
      ))}
    </div>
  );
}
