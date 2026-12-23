import type { UsageInfo, UsageBucket } from "../../types";

/** A reading older than this is shown dimmed with its age. The host refreshes
 * every ~3 min, so this only trips when refreshes keep failing (rate limit,
 * offline) or the account's token is idle-expired until its next use. */
const STALE_MS = 10 * 60 * 1000;

/** Humanize a duration: "<1m", "45m", "3h", "4d". */
export function humanize(ms: number): string {
  if (ms < 60_000) {
    return "<1m";
  }
  const mins = Math.round(ms / 60000);
  if (mins < 60) {
    return `${mins}m`;
  }
  const hrs = Math.round(mins / 60);
  if (hrs < 24) {
    return `${hrs}h`;
  }
  return `${Math.round(hrs / 24)}d`;
}

/** Short reason a usage refresh failed, from the host's `lastError`. */
export function usageErrorLabel(lastError: string): string {
  if (/\b429\b/.test(lastError)) {
    return "rate-limited";
  }
  if (/\b40[13]\b/.test(lastError)) {
    return "login rejected";
  }
  if (/\b5\d\d\b/.test(lastError)) {
    return "server error";
  }
  if (/timed out|ECONN|ENOTFOUND|EAI_AGAIN|AggregateError|socket/i.test(lastError)) {
    return "network error";
  }
  return "unavailable";
}

/** "retry in 4m" while a back-off is running, else "retrying". */
export function retryLabel(retryAt: number | undefined): string {
  const ms = (retryAt ?? 0) - Date.now();
  return ms > 0 ? `retry in ${humanize(ms)}` : "retrying";
}

/** Humanize the time until a rate-limit window resets, e.g. "45m", "3h", "4d". */
function resetLabel(resetsAt: string): string {
  const ms = new Date(resetsAt).getTime() - Date.now();
  if (!isFinite(ms) || ms <= 0) {
    return "now";
  }
  return humanize(ms);
}

function Bar({
  label,
  bucket,
  color,
  age,
}: {
  label: string;
  bucket: UsageBucket;
  color: string;
  /** Set only when the reading is stale. */
  age?: string;
}) {
  const pct = Math.max(0, Math.min(100, Math.round(bucket.utilization)));
  return (
    <div className="flex items-center gap-2">
      <div className="relative flex-1 h-[3px] rounded-full bg-[rgba(255,255,255,0.07)] overflow-hidden">
        {/* scaleX, not width — layout properties shouldn't animate. */}
        <div
          className="absolute inset-0 rounded-full origin-left transition-transform duration-500"
          style={{ transform: `scaleX(${pct / 100})`, backgroundColor: color }}
        />
      </div>
      <span className="text-[9px] text-vscode-descriptionFg opacity-70 tabular-nums whitespace-nowrap">
        {pct}% {label} · {resetLabel(bucket.resetsAt)}
        {age ? ` · as of ${age} ago` : ""}
      </span>
    </div>
  );
}

/** Two thin subscription-usage bars at the bottom of the composer: a yellow
 * 5-hour session bar and a red 7-day weekly bar — the data behind Claude Code's
 * official "Account & Usage" panel, fetched per the active conversation's
 * account. A failed refresh keeps the last reading (dimmed with its age once
 * stale) rather than hiding the bars. Before any reading exists, a failed
 * refresh shows a one-line reason instead of the bars. */
export default function UsageBars({ usage }: { usage: UsageInfo | null }) {
  if (!usage) {
    return null;
  }
  if (!usage.fiveHour && !usage.sevenDay) {
    if (!usage.lastError) {
      return null; // a reading with no limits in it — nothing to draw
    }
    return (
      <div
        className="px-3 pb-2 pt-0.5"
        title={`No usage reading yet — the latest refresh failed (${usage.lastError}). It retries on its own.`}
      >
        <span className="text-[9px] text-vscode-descriptionFg opacity-60 whitespace-nowrap">
          Usage unavailable — {usageErrorLabel(usage.lastError)} ·{" "}
          {retryLabel(usage.retryAt)}
        </span>
      </div>
    );
  }
  const ageMs = usage.fetchedAt ? Date.now() - usage.fetchedAt : 0;
  const age = ageMs > STALE_MS ? humanize(ageMs) : undefined;
  const title = usage.fetchedAt
    ? `Updated ${new Date(usage.fetchedAt).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      })}${
        usage.lastError
          ? ` — the latest refresh failed (${usage.lastError}); showing the last reading`
          : ""
      }`
    : undefined;
  return (
    <div
      className={`flex flex-col gap-1 px-3 pb-2 pt-0.5${age ? " opacity-60" : ""}`}
      title={title}
    >
      {usage.fiveHour && (
        <Bar label="session" bucket={usage.fiveHour} color="#fbbf24" age={age} />
      )}
      {usage.sevenDay && (
        <Bar label="weekly" bucket={usage.sevenDay} color="#f87171" age={age} />
      )}
    </div>
  );
}
