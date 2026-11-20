import { useRef, useEffect, useState, useMemo } from "react";
import type { DragEvent as ReactDragEvent } from "react";
import type { SessionInfo, SessionMarker } from "../../types";

interface TabBarProps {
  sessions: SessionInfo[];
  openTabIds: string[];
  tabNames?: Record<string, string>;
  /** Post-it identity per tab: emoji when picked, else a tiny color swatch. */
  tabMarkers?: Record<string, SessionMarker>;
  /** Epoch ms of each tab's last completed reply — drives the idle counters. */
  tabLastReply?: Record<string, number>;
  currentTabId?: string;
  runningSessionIds: string[];
  onSelect: (sessionId: string) => void;
  onClose: (sessionId: string) => void;
  onNewChat: () => void;
  /** Start a chat in a fresh git worktree with a duplicated, port-remapped env. */
  onNewWorktree?: () => void;
  /** Toggle the two-conversations-side-by-side view. */
  onToggleSplit?: () => void;
  splitActive?: boolean;
  /** Which pane this strip belongs to (drag & drop routes through it). */
  paneIndex?: number;
  /** False when the OTHER pane owns the real-time stream — the current tab
   * renders muted so the working pane is obvious at a glance. */
  paneFocused?: boolean;
  /** Drop handler: reorder within this strip or adopt a tab from the other
   * pane's strip, inserting at `index`. */
  onMoveTab?: (tabId: string, targetPane: number, index: number) => void;
  /** Close all tabs (running conversations stay open). */
  onCloseAll?: () => void;
  onListSessions: () => void;
  summarizingIds?: string[];
  summarizeProgress?: { done: number; total: number } | null;
  onSummarizeSession?: (sessionId: string) => void;
  onSummarizeAll?: () => void;
  /** Export a conversation as a .zip (session log + transcript + handoff). */
  onExport?: (sessionId: string) => void;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return text.slice(0, max).trimEnd() + "\u2026";
}

function isDraftTab(id: string): boolean {
  return id.startsWith("draft-");
}

/** Compact "waiting since" label: now → 5m → 3h → 2d. */
function formatIdle(elapsedMs: number): string {
  const s = Math.max(0, Math.floor(elapsedMs / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

/** Idle-time counter: how long a conversation has been sitting on a finished
 * reply, waiting for a follow-up. Yellow so forgotten chats catch the eye. */
export function IdleBadge({ since, now, dim }: { since: number; now: number; dim?: boolean }) {
  const label = formatIdle(now - since);
  return (
    <span
      className={`shrink-0 px-1 py-px rounded text-[9px] font-medium tabular-nums leading-[13px] bg-[rgba(234,179,8,0.13)] text-[#eab308] ${
        dim ? "opacity-70" : ""
      }`}
      title={
        label === "now"
          ? "Reply finished just now"
          : `Waiting since the last reply finished ${label} ago`
      }
    >
      {label}
    </span>
  );
}

/** Box with an arrow leaving it: "take this conversation elsewhere". */
function ExportIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7" />
      <polyline points="16 6 12 2 8 6" />
      <line x1="12" y1="2" x2="12" y2="15" />
    </svg>
  );
}

function Spinner() {
  return (
    <svg className="animate-spin" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
      <circle cx="12" cy="12" r="9" opacity="0.25" />
      <path d="M21 12a9 9 0 0 0-9-9" strokeLinecap="round" />
    </svg>
  );
}

function groupByTime(sessions: SessionInfo[]): { label: string; items: SessionInfo[] }[] {
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const weekAgo = todayStart.getTime() - 7 * 86400000;

  const today: SessionInfo[] = [];
  const week: SessionInfo[] = [];
  const older: SessionInfo[] = [];

  for (const s of sessions) {
    if (s.modifiedAt >= todayStart.getTime()) today.push(s);
    else if (s.modifiedAt >= weekAgo) week.push(s);
    else older.push(s);
  }

  const groups: { label: string; items: SessionInfo[] }[] = [];
  if (today.length) groups.push({ label: "Today", items: today });
  if (week.length) groups.push({ label: "Previous 7 days", items: week });
  if (older.length) groups.push({ label: "Older", items: older });
  return groups;
}

export default function TabBar({
  sessions,
  openTabIds,
  tabNames,
  tabMarkers,
  tabLastReply,
  currentTabId,
  runningSessionIds,
  onSelect,
  onClose,
  onNewChat,
  onNewWorktree,
  onToggleSplit,
  splitActive,
  paneIndex,
  paneFocused,
  onMoveTab,
  onCloseAll,
  onListSessions,
  summarizingIds,
  summarizeProgress,
  onSummarizeSession,
  onSummarizeAll,
  onExport,
}: TabBarProps) {
  const [showHistory, setShowHistory] = useState(false);
  const [search, setSearch] = useState("");
  const historyRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  // Clock for the idle counters — a 15s tick keeps minute labels honest.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(t);
  }, []);

  // ── Tab drag & drop: reorder within this strip, or move a conversation to
  // the other pane's strip. Payload rides a custom MIME so external file
  // drags (handled elsewhere) never trigger tab-drop logic.
  const DRAG_MIME = "application/x-luxure-tab";
  const stripRef = useRef<HTMLDivElement>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);

  const computeDropIndex = (e: ReactDragEvent): number => {
    const strip = stripRef.current;
    if (!strip) {
      return 0;
    }
    const els = [...strip.querySelectorAll("[data-tab-id]")] as HTMLElement[];
    for (let i = 0; i < els.length; i++) {
      const r = els[i].getBoundingClientRect();
      if (e.clientX < r.left + r.width / 2) {
        return i;
      }
    }
    return els.length;
  };

  const handleStripDragOver = (e: ReactDragEvent) => {
    if (!onMoveTab || !e.dataTransfer.types.includes(DRAG_MIME)) {
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setDropIndex(computeDropIndex(e));
  };

  const handleStripDrop = (e: ReactDragEvent) => {
    if (!onMoveTab || !e.dataTransfer.types.includes(DRAG_MIME)) {
      return;
    }
    e.preventDefault();
    setDropIndex(null);
    try {
      const { tabId } = JSON.parse(e.dataTransfer.getData(DRAG_MIME));
      if (typeof tabId === "string" && tabId) {
        onMoveTab(tabId, paneIndex ?? 0, computeDropIndex(e));
      }
    } catch {
      // Malformed payload — ignore the drop.
    }
  };

  const handleStripDragLeave = (e: ReactDragEvent) => {
    if (!stripRef.current?.contains(e.relatedTarget as Node)) {
      setDropIndex(null);
    }
  };

  // Keep the shown conversation in view: stale tabs are sorted to the right
  // end, which can sit past the edge of a narrow (scrollbar-less) strip.
  const currentIndex = currentTabId ? openTabIds.indexOf(currentTabId) : -1;
  useEffect(() => {
    const strip = stripRef.current;
    const el = strip
      ? ([...strip.querySelectorAll("[data-tab-id]")] as HTMLElement[]).find(
          (t) => t.dataset.tabId === currentTabId
        )
      : undefined;
    if (!strip || !el) {
      return;
    }
    const s = strip.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (r.left < s.left) {
      strip.scrollLeft -= s.left - r.left;
    } else if (r.right > s.right) {
      strip.scrollLeft += r.right - s.right;
    }
  }, [currentTabId, currentIndex]);

  useEffect(() => {
    if (!showHistory) return;
    const handle = (e: MouseEvent) => {
      if (historyRef.current && !historyRef.current.contains(e.target as Node)) {
        setShowHistory(false);
        setSearch("");
      }
    };
    const t = setTimeout(() => document.addEventListener("mousedown", handle), 30);
    return () => {
      clearTimeout(t);
      document.removeEventListener("mousedown", handle);
    };
  }, [showHistory]);

  useEffect(() => {
    if (showHistory) searchRef.current?.focus();
  }, [showHistory]);

  const sessionMap = useMemo(() => {
    const m = new Map<string, SessionInfo>();
    for (const s of sessions) m.set(s.id, s);
    return m;
  }, [sessions]);

  const runningSet = useMemo(() => new Set(runningSessionIds), [runningSessionIds]);
  const summarizingSet = useMemo(
    () => new Set(summarizingIds || []),
    [summarizingIds]
  );

  const tabs = useMemo(() => {
    return openTabIds.map((id) => {
      // Prefer the name the extension derived from the conversation; fall back
      // to the session list, then to a friendly placeholder — never a raw id.
      const provided = tabNames?.[id];
      if (provided) {
        return { id, label: truncate(provided, 22), isDraft: provided === "New chat" };
      }
      const session = sessionMap.get(id);
      if (session) {
        return {
          id,
          label: truncate(session.title || session.firstMessage, 22),
          isDraft: false,
        };
      }
      return { id, label: "New chat", isDraft: isDraftTab(id) };
    });
  }, [openTabIds, tabNames, sessionMap]);

  const filteredSessions = useMemo(() => {
    if (!search.trim()) return sessions;
    const q = search.toLowerCase();
    return sessions.filter(
      (s) =>
        s.firstMessage.toLowerCase().includes(q) ||
        !!s.title?.toLowerCase().includes(q) ||
        !!s.summary?.toLowerCase().includes(q)
    );
  }, [sessions, search]);

  const groups = useMemo(() => groupByTime(filteredSessions), [filteredSessions]);

  return (
    <div className="flex items-center border-b border-[rgba(255,255,255,0.08)] bg-[var(--app-bg)] min-h-[32px]">
      <div
        ref={stripRef}
        className={`flex-1 flex items-center overflow-x-auto no-scrollbar min-h-[30px] ${
          dropIndex !== null ? "bg-[rgba(96,165,250,0.04)]" : ""
        }`}
        onDragOver={handleStripDragOver}
        onDrop={handleStripDrop}
        onDragLeave={handleStripDragLeave}
      >
        {tabs.map((tab, i) => {
          const isCurrent = tab.id === currentTabId;
          const running = runningSet.has(tab.id);

          return (
            <div
              key={tab.id}
              data-tab-id={tab.id}
              draggable={!!onMoveTab}
              onDragStart={(e) => {
                e.dataTransfer.setData(DRAG_MIME, JSON.stringify({ tabId: tab.id }));
                e.dataTransfer.effectAllowed = "move";
              }}
              onDragEnd={() => setDropIndex(null)}
              className={`group relative flex items-center border-r border-[rgba(255,255,255,0.04)] transition-colors shrink-0 ${
                dropIndex === i ? "tab-drop-before" : ""
              } ${
                isCurrent
                  ? paneFocused === false
                    ? "bg-[rgba(255,255,255,0.05)] text-vscode-fg"
                    : "bg-[var(--app-surface-2)] text-vscode-fg"
                  : "text-vscode-descriptionFg hover:text-vscode-fg hover:bg-[rgba(255,255,255,0.04)]"
              }`}
            >
              <button
                type="button"
                onClick={() => onSelect(tab.id)}
                aria-current={isCurrent ? "page" : undefined}
                className="flex items-center gap-1 pl-3 pr-0.5 py-1.5 text-[11px] whitespace-nowrap min-w-0"
              >
                {running && !isCurrent && (
                  <span
                    className="w-1.5 h-1.5 rounded-full bg-[#f59e0b] shrink-0 animate-pulse"
                    title="Running in background"
                  />
                )}
                {tabMarkers?.[tab.id] &&
                  (tabMarkers[tab.id].emoji ? (
                    <span className="shrink-0 text-[12px] leading-none" aria-hidden="true">
                      {tabMarkers[tab.id].emoji}
                    </span>
                  ) : (
                    <span
                      className="shrink-0 w-2 h-2 rounded-[1px]"
                      style={{ backgroundColor: tabMarkers[tab.id].color }}
                      aria-hidden="true"
                    />
                  ))}
                <span className={`truncate max-w-[130px] ${tab.isDraft ? "italic opacity-70" : ""}`}>
                  {tab.label}
                </span>
                {!running && !!tabLastReply?.[tab.id] && (
                  <IdleBadge since={tabLastReply[tab.id]} now={now} />
                )}
              </button>
              <button
                type="button"
                onClick={() => onClose(tab.id)}
                aria-label={`Close ${tab.label}`}
                className="mr-1 p-0.5 rounded opacity-0 group-hover:opacity-60 group-focus-within:opacity-60 focus-visible:opacity-100 hover:!opacity-100 hover:bg-[rgba(255,255,255,0.1)] transition-all"
                title="Close tab"
              >
                <svg width="10" height="10" viewBox="0 0 12 12" stroke="currentColor" strokeWidth="1.5" fill="none" strokeLinecap="round">
                  <path d="M3 3l6 6M9 3l-6 6" />
                </svg>
              </button>
            </div>
          );
        })}
        {dropIndex !== null && dropIndex >= tabs.length && (
          <span className="w-0.5 self-stretch my-1 bg-[#60a5fa] rounded shrink-0" aria-hidden="true" />
        )}
      </div>

      <div className="flex items-center shrink-0 border-l border-[rgba(255,255,255,0.06)] px-1 gap-0.5">
        <button
          onClick={onNewChat}
          aria-label="New conversation"
          className="p-1 rounded text-vscode-descriptionFg hover:text-vscode-fg hover:bg-[rgba(255,255,255,0.06)] transition-colors"
          title="New conversation"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>

        {onNewWorktree && (
          <button
            onClick={onNewWorktree}
            aria-label="New conversation in an isolated git worktree"
            className="p-1 rounded text-[#eab308] hover:text-[#facc15] hover:bg-[rgba(234,179,8,0.15)] transition-colors"
            title="New conversation in an isolated git worktree + duplicated environment (remapped ports)"
          >
            {/* git-branch glyph — signals a separate, isolated working copy */}
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="6" y1="3" x2="6" y2="15" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <path d="M18 9a9 9 0 0 1-9 9" />
            </svg>
          </button>
        )}

        {onToggleSplit && (
          <button
            onClick={onToggleSplit}
            aria-label={splitActive ? "Close split view" : "Split: show a second conversation"}
            aria-pressed={splitActive}
            title={splitActive ? "Close split view" : "Split: show a second conversation side by side"}
            className={`p-1 rounded transition-colors ${
              splitActive
                ? "text-[#60a5fa] bg-[rgba(96,165,250,0.12)]"
                : "text-vscode-descriptionFg hover:text-vscode-fg hover:bg-[rgba(255,255,255,0.06)]"
            }`}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <line x1="12" y1="4" x2="12" y2="20" />
            </svg>
          </button>
        )}

        {onSummarizeAll && (
          <button
            onClick={onSummarizeAll}
            disabled={!!summarizeProgress}
            aria-label="Generate titles and summaries for all conversations"
            title="Generate titles & summaries for all conversations"
            className={`p-1 rounded transition-colors flex items-center gap-1 ${
              summarizeProgress
                ? "text-[#60a5fa]"
                : "text-vscode-descriptionFg hover:text-vscode-fg hover:bg-[rgba(255,255,255,0.06)]"
            }`}
          >
            {summarizeProgress ? (
              <Spinner />
            ) : (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10z" />
              </svg>
            )}
            {summarizeProgress && (
              <span className="text-[9px] tabular-nums">
                {summarizeProgress.done}/{summarizeProgress.total}
              </span>
            )}
          </button>
        )}

        <div className="relative" ref={historyRef}>
          <button
            onClick={() => {
              onListSessions();
              setShowHistory((prev) => !prev);
              setSearch("");
            }}
            aria-label="Conversation history"
            aria-expanded={showHistory}
            className={`p-1 rounded transition-colors ${
              showHistory
                ? "text-vscode-fg bg-[rgba(255,255,255,0.06)]"
                : "text-vscode-descriptionFg hover:text-vscode-fg hover:bg-[rgba(255,255,255,0.06)]"
            }`}
            title="History"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="10" />
              <polyline points="12 6 12 12 16 14" />
            </svg>
          </button>

          {showHistory && (
            <div className="absolute top-full right-0 mt-1 w-[min(280px,calc(100vw-16px))] max-h-[400px] bg-[var(--vscode-dropdown-background,var(--vscode-input-background))] border border-[rgba(255,255,255,0.1)] rounded-lg shadow-2xl z-50 flex flex-col overflow-hidden" data-history-dropdown>
              <div className="px-2 py-1.5 border-b border-[rgba(255,255,255,0.06)]">
                <input
                  ref={searchRef}
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search conversations..."
                  className="w-full bg-[rgba(255,255,255,0.04)] text-[11px] text-vscode-fg placeholder:text-vscode-descriptionFg px-2 py-1 rounded border border-[rgba(255,255,255,0.06)] outline-none focus:border-[rgba(96,165,250,0.4)]"
                />
              </div>

              <div className="flex-1 overflow-y-auto">
                {groups.length === 0 ? (
                  <div className="px-3 py-6 text-center text-[11px] text-vscode-descriptionFg opacity-50">
                    {search ? "No matches" : "No conversations yet"}
                  </div>
                ) : (
                  groups.map((group) => (
                    <div key={group.label}>
                      <div className="px-3 py-1 text-[9px] font-semibold text-vscode-descriptionFg uppercase tracking-wider opacity-60 sticky top-0 bg-[var(--vscode-dropdown-background,var(--vscode-input-background))]">
                        {group.label}
                      </div>
                      {group.items.map((session) => {
                        const isCurrent = session.id === currentTabId;
                        const isOpen = openTabIds.includes(session.id);
                        const isRunning = runningSet.has(session.id);
                        const isSummarizing = summarizingSet.has(session.id);
                        const label = session.title || session.firstMessage;
                        const selectSession = () => {
                          onSelect(session.id);
                          setShowHistory(false);
                          setSearch("");
                        };
                        return (
                          <div
                            key={session.id}
                            role="button"
                            tabIndex={0}
                            title={session.summary || undefined}
                            onClick={selectSession}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                selectSession();
                              }
                            }}
                            className={`group w-full px-3 py-1.5 text-left transition-colors flex items-center gap-2 cursor-pointer ${
                              isCurrent
                                ? "bg-[rgba(59,130,246,0.08)]"
                                : "hover:bg-[rgba(255,255,255,0.04)]"
                            }`}
                          >
                            {isRunning && (
                              <span className="w-1.5 h-1.5 rounded-full bg-[#f59e0b] shrink-0 animate-pulse" />
                            )}
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 opacity-40">
                              <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                            </svg>
                            <div className="flex-1 min-w-0">
                              <div className={`text-[11px] leading-snug truncate ${
                                isCurrent ? "text-[#60a5fa]" : "text-vscode-fg"
                              }`}>
                                {truncate(label, 45)}
                              </div>
                            </div>
                            {!isRunning && (
                              <IdleBadge
                                since={tabLastReply?.[session.id] ?? session.modifiedAt}
                                now={now}
                                dim
                              />
                            )}
                            {onExport && (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onExport(session.id);
                                  setShowHistory(false);
                                  setSearch("");
                                }}
                                aria-label={`Export "${truncate(label, 40)}" as a zip`}
                                title="Export as a .zip: continue it in another CLI or hand it to someone"
                                className="shrink-0 p-0.5 rounded text-vscode-descriptionFg opacity-0 group-hover:opacity-70 group-focus-within:opacity-70 focus-visible:opacity-100 hover:!opacity-100 hover:bg-[rgba(255,255,255,0.1)] transition-all"
                              >
                                <ExportIcon size={12} />
                              </button>
                            )}
                            {onSummarizeSession && (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onSummarizeSession(session.id);
                                }}
                                disabled={isSummarizing}
                                title={
                                  session.title
                                    ? "Regenerate title & summary"
                                    : "Generate title & summary"
                                }
                                className="shrink-0 p-0.5 rounded text-vscode-descriptionFg opacity-0 group-hover:opacity-70 group-focus-within:opacity-70 focus-visible:opacity-100 hover:!opacity-100 hover:bg-[rgba(255,255,255,0.1)] transition-all"
                              >
                                {isSummarizing ? (
                                  <Spinner />
                                ) : (
                                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10z" />
                                  </svg>
                                )}
                              </button>
                            )}
                            {isOpen && (
                              <span className="text-[8px] text-vscode-descriptionFg opacity-40 shrink-0">
                                open
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>

        {onExport && (
          <button
            onClick={() => currentTabId && onExport(currentTabId)}
            disabled={!currentTabId || isDraftTab(currentTabId)}
            aria-label="Export this conversation as a zip"
            title={
              !currentTabId || isDraftTab(currentTabId)
                ? "Export: send a message first, then export this conversation as a .zip"
                : "Export this conversation as a .zip: continue it in another CLI or hand it to someone"
            }
            className="p-1 rounded text-vscode-descriptionFg hover:text-vscode-fg hover:bg-[rgba(255,255,255,0.06)] transition-colors disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-vscode-descriptionFg"
          >
            <ExportIcon />
          </button>
        )}

        {onCloseAll && (
          <button
            onClick={onCloseAll}
            aria-label="Close all tabs"
            title="Close all tabs — running conversations stay open; everything remains in History"
            className="p-1 rounded text-vscode-descriptionFg hover:text-[#f87171] hover:bg-[rgba(248,113,113,0.1)] transition-colors"
          >
            {/* stacked tabs with an ✕ — "close the whole strip" */}
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 16V7a3 3 0 0 1 3-3h9" />
              <rect x="7" y="7" width="14" height="13" rx="2" />
              <path d="M11.5 11l5 5M16.5 11l-5 5" />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
}
