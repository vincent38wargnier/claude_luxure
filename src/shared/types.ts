export type Mode = "agent" | "plan";
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export const EFFORT_LEVELS: { id: EffortLevel; label: string; short: string }[] = [
  { id: "low", label: "Low", short: "Lo" },
  { id: "medium", label: "Medium", short: "Med" },
  { id: "high", label: "High", short: "Hi" },
  { id: "xhigh", label: "Extra High", short: "XHi" },
  { id: "max", label: "Max", short: "Max" },
];

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  images?: string[];
  timestamp: number;
  isStreaming?: boolean;
  diff?: DiffInfo;
  cost?: CostInfo;
  activities?: ActivityEvent[];
  /** Ordered interleaving of prose and activity for an assistant turn, so file
   * edits / tool steps render where they happened relative to the text rather
   * than lumped above it. Absent on older messages (fall back to activities). */
  timeline?: TimelinePart[];
  forkInfo?: ForkInfo;
  /** Marks the message after which the context was summarized (/compact or
   * auto-compaction). Anchors the "Context summarized" divider in the chat. */
  compactBoundary?: boolean;
  /** Set when this message reflects an auth failure (a 401/403) for the given
   * account — the webview renders an inline "Reconnect <label>" button on it. */
  authErrorAccountId?: string;
  authErrorAccountLabel?: string;
  /** Facts about the finished turn (set on finalize) — drives the quiet
   * "Done · 4m12s · …" settle line that anchors the end of a turn. */
  turnStats?: TurnStats;
}

/** Summary of a completed assistant turn. Counts are derived from the
 * timeline at render time; only what the webview can't compute lives here. */
export interface TurnStats {
  durationMs?: number;
}

/** One segment of an assistant turn's timeline: either a run of prose, or a
 * contiguous run of activity (tool calls / thinking) between prose segments. */
export type TimelinePart =
  | { type: "text"; text: string }
  | { type: "activities"; activities: ActivityEvent[] };

/** Marks a user message that is a fork point with multiple edited versions. */
export interface ForkInfo {
  anchorId: string;
  index: number;
  total: number;
}

export interface DiffInfo {
  filePath: string;
  hunks: string;
  status: "pending" | "accepted" | "rejected";
}

export interface CostInfo {
  inputTokens: number;
  outputTokens: number;
  totalCostUsd: number;
}

export interface ContextInfo {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  contextWindow: number;
  model: string;
}

export interface AccountInfo {
  email: string;
  orgName?: string;
  subscriptionType?: string;
}

/** Which CLI an account authenticates — and therefore which bridge drives it.
 * "custom" is the Claude CLI pointed at an Anthropic-compatible endpoint
 * (GLM via z.ai, a raw Anthropic API key, a local proxy) with an API key
 * instead of an OAuth login — same ClaudeBridge, different credentials. */
export type AccountProvider = "claude" | "codex" | "custom";

/** Which env var carries a custom account's API key: ANTHROPIC_AUTH_TOKEN is
 * sent as `Authorization: Bearer` (GLM-style endpoints document this one),
 * ANTHROPIC_API_KEY as `x-api-key` (the Anthropic API's own key header). */
export type ApiKeyEnvVar = "ANTHROPIC_API_KEY" | "ANTHROPIC_AUTH_TOKEN";

/** Wire protocol a custom endpoint speaks, detected by the add-flow probe.
 * "anthropic" → the CLI talks to it directly (ANTHROPIC_BASE_URL);
 * "openai" → ClaudeBridge interposes the bundled api-bridge translator
 * sidecar (Anthropic in, /chat/completions out). */
export type CustomApiProtocol = "anthropic" | "openai";

/** An account selectable in the composer switcher. The "default" account uses
 * the ambient keychain login; others have their own isolated config dir
 * (CLAUDE_CONFIG_DIR or CODEX_HOME — a full login, full scope), so both chat
 * AND usage % work per-account and they can run in parallel. */
export interface StoredAccount {
  id: string;
  label: string;
  email?: string;
  subscriptionType?: string;
  isDefault: boolean;
  /** Isolated config dir for a non-default account (undefined for Default).
   * CLAUDE_CONFIG_DIR for a Claude account, CODEX_HOME for a Codex one — the
   * two CLIs use the same "everything lives under one dir" isolation model. */
  configDir?: string;
  /** Absent on accounts stored before Codex support — treat as "claude". */
  provider?: AccountProvider;
  /** Custom-API account: the endpoint injected as ANTHROPIC_BASE_URL.
   * Undefined → the default api.anthropic.com. The key itself lives in
   * SecretStorage (keyed by account id), never in stored state. */
  baseUrl?: string;
  /** Custom-API account: model ids the endpoint serves — the picker's list. */
  models?: { id: string; label: string }[];
  /** Custom-API account: the model new conversations start on (updated every
   * time the user picks one, so the choice sticks across windows). */
  defaultModel?: string;
  /** Custom-API account: which env var carries the key (default AUTH_TOKEN). */
  keyEnvVar?: ApiKeyEnvVar;
  /** Custom-API account: the endpoint's wire protocol (default "anthropic").
   * "openai" accounts run through the api-bridge translator sidecar. */
  protocol?: CustomApiProtocol;
}

/** One rate-limit bucket from GET /api/oauth/usage. */
export interface UsageBucket {
  utilization: number; // 0-100
  resetsAt: string; // ISO timestamp
}

/** Subscription usage for the active conversation's account. */
export interface UsageInfo {
  fiveHour?: UsageBucket | null;
  sevenDay?: UsageBucket | null;
  sevenDaySonnet?: UsageBucket | null;
  sevenDayOpus?: UsageBucket | null;
  /** When this reading was fetched (epoch ms). Failed refreshes keep the last
   * reading, so it can be old — the bars say so once it is. */
  fetchedAt?: number;
  /** Why the most recent refresh failed, if it did (e.g. "HTTP 429"). With no
   * buckets at all, this is a "no reading yet" notice rather than usage. */
  lastError?: string;
  /** When the next refresh attempt is allowed (epoch ms), after a failure. */
  retryAt?: number;
}

export interface ToolResultData {
  content: string;
  isError?: boolean;
  /** Images carried by the tool result (e.g. a browser screenshot), as data
   * URLs, so the card can render the actual pixels instead of an
   * "[image: image/png]" marker. */
  images?: string[];
}

/** One drawing instruction for annotate_screenshot, rendered onto the image by
 * the webview canvas. Coordinates are pixels by default; `unit: "percent"`
 * makes every coordinate/size a 0-100 fraction of the image dimensions. */
export interface ProofAnnotation {
  kind: "rect" | "ellipse" | "highlight" | "arrow" | "text" | "badge";
  // rect / ellipse / highlight: x, y, width, height (top-left + size)
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  // arrow: tail (x1,y1) -> head (x2,y2)
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  /** Label drawn near the shape; the content for kind "text" / "badge". */
  text?: string;
  /** CSS color; defaults to red (#FF3B30). */
  color?: string;
  unit?: "px" | "percent";
}

export type ActivityEvent =
  | {
      type: "tool_use";
      toolName: string;
      toolInput: Record<string, unknown>;
      toolUseId?: string;
      result?: ToolResultData;
      /** Set when this call was made by a subagent: the tool_use id of the
       * Agent call that spawned it — used to nest it under that task card. */
      parentToolUseId?: string;
    }
  | {
      type: "tool_result";
      toolUseId: string;
      content: string;
      isError?: boolean;
      images?: string[];
      parentToolUseId?: string;
    }
  | { type: "thinking"; text: string; parentToolUseId?: string }
  | { type: "thinking_delta"; text: string; parentToolUseId?: string }
  /** A screenshot/image Claude explicitly presented to the user (via the
   * extension's luxure MCP tools) — rendered as a prominent image card. */
  | { type: "proof"; images: string[]; caption?: string }
  /** A subagent run spawned via the Agent tool — a live card updated in place
   * from the CLI's system:task_started/task_progress/task_updated/
   * task_notification events. The agent's own tool calls (tagged with
   * parentToolUseId) nest under it as `children`. */
  | {
      type: "task";
      /** tool_use id of the spawning Agent call — the join key for progress
       * events, child activities and the final tool_result. */
      toolUseId: string;
      /** CLI-assigned task id (from system:task_started). */
      taskId?: string;
      subagentType?: string;
      description?: string;
      prompt?: string;
      /** Launched with run_in_background: keeps running after the parent turn
       * ends; a task-notification later resumes the model automatically. */
      background?: boolean;
      status: "running" | "completed" | "failed";
      /** One-line live summary from the latest task_progress event. */
      progressSummary?: string;
      lastToolName?: string;
      toolUses?: number;
      totalTokens?: number;
      durationMs?: number;
      /** The agent's own activity, nested under the card (capped). */
      children?: ActivityEvent[];
      result?: ToolResultData;
    };

export type TaskActivity = Extract<ActivityEvent, { type: "task" }>;

/** One deduped past prompt from this project's CLI transcripts — the corpus
 * behind the composer's history suggestions. */
export interface PromptHistoryEntry {
  text: string;
  /** Times this exact prompt (case/whitespace-insensitive) was sent. */
  count: number;
  /** Epoch ms of the most recent send. */
  lastUsed: number;
}

export const AVAILABLE_MODELS = [
  // The CLI's `fable` alias resolves to Fable 5.2 (CLI 2.1.321 alias table),
  // so the tag lives on that entry; Fable 5 keeps an explicit one.
  { id: "claude-fable-5-2", alias: "fable", label: "Fable 5.2" },
  { id: "claude-fable-5", alias: "fable-5", label: "Fable 5" },
  // Opus 5.6 is baked into CLI 2.1.355+ (its `opus` alias); older CLIs map
  // `opus` to 5.5 but still run this id, so the tag stays explicit.
  { id: "claude-opus-5-6", alias: "opus-5-6", label: "Opus 5.6" },
  { id: "claude-opus-5-5", alias: "opus-5-5", label: "Opus 5.5" },
  { id: "claude-opus-5", alias: "opus-5", label: "Opus 5" },
  { id: "claude-sonnet-4-20250514", alias: "sonnet", label: "Sonnet 4" },
  { id: "claude-opus-4-20250514", alias: "opus", label: "Opus 4" },
  { id: "claude-haiku-4-5-20251001", alias: "haiku", label: "Haiku 4.5" },
] as const;

export interface SessionInfo {
  id: string;
  firstMessage: string;
  timestamp: string;
  messageCount: number;
  modifiedAt: number;
  /** Claude-generated short title (replaces the raw first-message slice in the
   * list when present). Produced on demand via the summarize action. */
  title?: string;
  /** Claude-generated 1-2 sentence summary, shown on hover. */
  summary?: string;
}

/** Visual identity mark for a conversation: a post-it color assigned when the
 * tab is created plus an emoji picked by a Haiku one-shot from the content.
 * Clicking the post-it opens a small editor for a user note; when a note is
 * set the sticky shows the note instead of the emoji. */
export interface SessionMarker {
  emoji?: string;
  color: string;
  /** User-typed note shown on the sticky in place of the emoji when set. */
  note?: string;
}

export type SkillScope = "global" | "project";

export interface SkillInfo {
  id: string;
  scope: SkillScope;
  command: string;
  name: string;
  description?: string;
  path: string;
}

export type WebviewMessage =
  | { type: "sendMessage"; text: string; images?: string[]; mentions?: string[]; tabId?: string }
  | { type: "editMessage"; messageId: string; text: string; images?: string[] }
  | { type: "switchFork"; anchorId: string; index: number }
  | { type: "cancelRequest" }
  | { type: "mode"; mode: Mode }
  | { type: "changeModel"; model: string }
  | { type: "changeEffort"; effort: EffortLevel }
  | { type: "changeGlobalMemory"; enabled: boolean }
  | { type: "newConversation" }
  | { type: "newWorktreeConversation" }
  | { type: "switchSession"; sessionId: string; pane?: number; perfId?: string }
  | { type: "closeTab"; sessionId: string }
  /** Close every open tab except conversations with a turn still running. */
  | { type: "closeAllTabs" }
  /** Open/close the second pane (a full side-by-side instance). */
  | { type: "toggleSplit" }
  /** The user started interacting with this pane — route real-time streaming
   * (and the composer) to its conversation. */
  | { type: "focusPane"; pane: number }
  /** Drag & drop: reorder a tab within a strip or move it to the other pane,
   * inserting at `index`. */
  | { type: "moveTab"; tabId: string; pane: number; index: number }
  | { type: "listSessions" }
  | { type: "acceptChange"; filePath: string }
  | { type: "rejectChange"; filePath: string }
  | { type: "acceptAllChanges" }
  | { type: "rejectAllChanges" }
  | { type: "searchFiles"; query: string }
  /** Composer asks for this project's past-prompt corpus (once per load). */
  | { type: "requestPromptHistory" }
  /** Composer asks the local LLM ("magie") about the phrase being typed.
   * `draft` is the CURRENT LINE only; `priorDraft` carries any lines already
   * written above it. `kind` "continue" completes the phrase in place;
   * "expand" rewrites rough/keyword notes into the clean phrase the user
   * means. `examples` may be empty — the model then works from conversation
   * context alone. */
  | {
      type: "suggestPhrase";
      conversationId?: string;
      draft: string;
      examples: string[];
      kind?: "continue" | "expand";
      priorDraft?: string;
    }
  | {
      // Files dragged in from outside VS Code: the webview only gets blob
      // content (no filesystem path), so the host writes temp copies and
      // answers with `addFile` mentions pointing at them.
      type: "saveDroppedFiles";
      files: { name: string; dataBase64: string }[];
    }
  | {
      // Folders dragged in from outside VS Code: the webview only sees the
      // folder's name and listing, so the host finds the real directory on
      // disk and answers with an `addFile` mention.
      type: "resolveDroppedFolders";
      folders: { name: string; entries: string[]; truncated?: boolean }[];
      /** Absolute paths the drop's plain text carried, if any — checked first. */
      hints?: string[];
    }
  | { type: "openFile"; filePath: string }
  | { type: "openDiff"; filePath: string }
  | { type: "openExternal"; url: string }
  /** A chat link to a local file ("/abs/path", "rel/a.ts:42", file://…) —
   * VS Code's webview drops these itself, so the host opens them. */
  | { type: "openFileLink"; href: string }
  /** Lightbox "open in editor tab": the host writes the data URL to a temp
   * file and opens VS Code's native image preview (full-window, zoomable). */
  | { type: "openImageInEditor"; dataUrl: string; label?: string }
  | { type: "ready" }
  | { type: "listSkills" }
  | { type: "readSkill"; skillId: string }
  | { type: "saveSkill"; skillId: string; content: string }
  | { type: "createSkill"; scope: SkillScope; name: string }
  | { type: "deleteSkill"; skillId: string }
  | { type: "openMcpConfig" }
  | { type: "restartMcp" }
  | { type: "switchAccount"; accountId: string }
  | { type: "addAccount" }
  | { type: "removeAccount"; accountId: string }
  | { type: "reauthAccount"; accountId: string }
  | { type: "logoutAccount"; accountId: string }
  | { type: "refreshUsage" }
  | { type: "summarizeSession"; sessionId: string }
  | { type: "summarizeAllSessions" }
  /** Export a conversation as a .zip (default: the focused pane's). */
  | { type: "exportConversation"; sessionId?: string }
  /** Post-it clicked: re-pick the active conversation's emoji from recent context. */
  | { type: "setMarkerNote"; note: string }
  /** Park the composer's content as a saved draft on that conversation
   * (default: the focused pane's). Images: data URLs or cache resource URIs. */
  | { type: "saveDraft"; tabId?: string; text: string; images?: string[] }
  /** A saved draft was loaded back into the composer, or discarded. */
  | { type: "deleteDraft"; tabId?: string; draftId: string }
  | { type: "dismissTask"; toolUseId: string }
  /** Webview-side lag diagnostics, mirrored into the extension's log file
   * (prefixed `wv.`) so host and webview timings line up in one place. */
  | { type: "perfEvent"; event: string; fields?: Record<string, unknown> }
  /** Reply to an "annotateImage" render request: the burned-in PNG (data URL)
   * or the reason rendering failed. */
  | { type: "annotateResult"; requestId: string; dataUrl?: string; error?: string }
  /** Reveal older messages: widens the host-side display window for one
   * conversation (older messages are withheld to keep the webview heap small). */
  | { type: "loadEarlier"; tabId?: string }
  /** Heartbeat reply. Any incoming message counts as liveness; this one exists
   * so an idle-but-alive webview still answers pings. */
  | { type: "pong"; t?: number }
  /** Periodic heap telemetry from the webview memory watchdog. */
  | { type: "memStats"; usedMB: number; limitMB: number; pct: number }
  /** Heap crossed the pressure threshold — host trims display windows. */
  | { type: "memPressure"; usedMB: number; limitMB: number }
  /** Heap nearly exhausted — host restarts the webview before the renderer
   * OOM-crashes into an unrecoverable gray panel. */
  | { type: "memCritical"; usedMB: number; limitMB: number };

export type McpConnectionState = "connecting" | "connected" | "stopped" | "error";

/** Overall connection status of one configured MCP server. `connection` is
 * derived from the live Claude session's lifecycle (a running session connects
 * every server in `.mcp.json`) — intentionally tool-agnostic, with no per-tool
 * credential/token checks. */
export interface McpServerStatus {
  name: string;
  connection: McpConnectionState;
}

export type ExtensionMessage =
  /** perfId echoes a pending tab switch's id; perfSentAt (epoch ms) lets the
   * webview measure IPC transport + queue delay. Diagnostics only. */
  | { type: "state"; state: ExtensionState; perfId?: string; perfSentAt?: number }
  | { type: "mcpStatus"; servers: McpServerStatus[] }
  | { type: "streamToken"; text: string }
  | { type: "streamEnd" }
  | { type: "message"; message: ChatMessage }
  | {
      type: "error";
      error: string;
      /** Set when `error` is an auth failure (401) — the account whose token
       * couldn't authenticate, so the webview can render an inline "Reconnect"
       * button that re-runs the login for it. */
      authErrorAccountId?: string;
      authErrorAccountLabel?: string;
    }
  | { type: "fileSearchResults"; files: string[] }
  | { type: "promptHistory"; entries: PromptHistoryEntry[] }
  /** Local-LLM completion of `draft`; null when unavailable or empty. The
   * webview drops it if the composer text moved on since `draft`. `examples`
   * echoes the retrieved prompts the model actually saw, so the webview can
   * mark which suggestion words were copied from them vs invented. */
  | {
      type: "phraseSuggestion";
      draft: string;
      suggestion: string | null;
      /** Candidate completions, confidence-ranked (first === suggestion) —
       * the webview shows up to 3 magie rows, keyboard-style. */
      suggestions?: string[];
      examples: string[];
      kind?: "continue" | "expand";
    }
  | { type: "addFile"; filePath: string }
  | { type: "diffUpdate"; filePath: string; diff: string; status: "pending" | "accepted" | "rejected" }
  | { type: "costUpdate"; cost: CostInfo }
  | { type: "contextUpdate"; context: ContextInfo }
  | { type: "activity"; activity: ActivityEvent }
  /** In-place update of a task card (matched by task.toolUseId). When messageId
   * is set the task lives in that finalized message's timeline — background
   * agents keep reporting after their parent turn already ended. turnStats
   * rides along when the last agent of a finalized turn settles, restamping
   * its "Done · …" line with the real end-to-end duration. */
  | { type: "taskUpdate"; task: TaskActivity; messageId?: string; turnStats?: TurnStats }
  /** Live thinking-token counter for the streaming turn (system:thinking_tokens). */
  | { type: "thinkingTokens"; tokens: number }
  /** Transient status chip above the composer (API retry / rate limit); null clears. */
  | {
      type: "transientStatus";
      status: { kind: "retry" | "rate-limit"; text: string } | null;
    }
  | { type: "accountInfo"; account: AccountInfo }
  | { type: "sessionList"; sessions: SessionInfo[] }
  | {
      type: "openTabs";
      tabIds: string[];
      names?: Record<string, string>;
      /** Post-it identity per tab (emoji shows in the tab strip). */
      markers?: Record<string, SessionMarker>;
      /** Epoch ms of each tab's last completed reply — feeds the idle-time
       * counter that flags conversations left waiting for a follow-up. */
      lastReplyAt?: Record<string, number>;
      /** Editor-group layout: which tabs live in which pane and what each pane
       * shows. Pane 1 empty ⇔ split closed. */
      panes?: { tabIds: string[]; activeId: string | null }[];
      focusedPane?: number;
    }
  /** A conversation's key changed (edit → fresh draft, draft → real session
   * id, fork switch). Webview-only per-tab state — the follow-up queue —
   * moves with it. Sent before the old key's run is stopped. */
  | { type: "tabRenamed"; from: string; to: string }
  /** In-place update of one conversation's post-it (emoji picked / picking). */
  | { type: "markerUpdate"; key: string; marker: SessionMarker; busy?: boolean }
  /** Full display state of the UNFOCUSED pane's conversation (the focused
   * pane rides the real-time "state" + stream events). state undefined ⇒ the
   * split closed. Re-pushed while that conversation streams. */
  | { type: "paneState"; pane: number; state?: ExtensionState; perfSentAt?: number }
  | { type: "cliStatus"; status: "starting" | "ready" | "busy" | "error" | "stopped" }
  | { type: "slashCommands"; commands: string[] }
  | { type: "skillsList"; skills: SkillInfo[] }
  | { type: "skillContent"; skillId: string; content: string }
  | { type: "skillsError"; error: string }
  | { type: "skillsSaved"; skillId: string }
  | { type: "accountsList"; accounts: StoredAccount[]; activeAccountId: string }
  | { type: "usageUpdate"; usage: UsageInfo | null }
  | {
      type: "usageByAccount";
      usageByAccount: Record<string, UsageInfo | null>;
      /** Account ids whose stored login can no longer authenticate and can't
       * self-heal (expired token, no refresh token) → show a Reconnect button. */
      disconnected?: Record<string, boolean>;
      /** Account ids the user deliberately disconnected (their token was
       * deleted) — a subset of `disconnected`, worded "disconnected" rather
       * than "session expired". */
      loggedOut?: Record<string, boolean>;
    }
  | {
      type: "summarizeStatus";
      sessionId: string;
      status: "pending" | "done" | "error";
      title?: string;
      summary?: string;
    }
  | { type: "summarizeProgress"; done: number; total: number }
  /** Ask the webview to burn annotations into an image on a canvas (the
   * webview is the only place with full drawing/typography support — no native
   * image deps in the extension host). Answered with "annotateResult". */
  | {
      type: "annotateImage";
      requestId: string;
      image: string;
      annotations: ProofAnnotation[];
    }
  /** Liveness probe; the webview answers "pong". A visible webview that stays
   * silent gets recreated (a crashed renderer emits no VS Code event). */
  | { type: "ping"; t: number };

export interface ExtensionState {
  mode: Mode;
  model?: string;
  /** Which CLI the active conversation is bound to — drives the model picker
   * and the "Ask Claude/Codex anything…" placeholder. */
  provider?: AccountProvider;
  /** Provider-supplied model list. Set for Codex (its models depend on the
   * signed-in account); undefined for Claude, whose list is static. */
  modelOptions?: { id: string; label: string }[];
  effort?: EffortLevel;
  /** Whether this conversation loads the user-level (global) CLAUDE.md.
   * Defaults to true; false means the machine-wide memory is withheld. */
  globalMemory?: boolean;
  messages: ChatMessage[];
  cliStatus: "starting" | "ready" | "busy" | "error" | "stopped";
  pendingDiffs: { filePath: string; diff: string }[];
  sessionId?: string;
  activeTabId?: string;
  isStreaming?: boolean;
  streamingText?: string;
  runningSessionIds?: string[];
  cost?: CostInfo;
  contextInfo?: ContextInfo;
  workspacePath?: string;
  accountEmail?: string;
  accountOrg?: string;
  slashCommands?: string[];
  contextSummarized?: boolean;
  accounts?: StoredAccount[];
  activeAccountId?: string;
  usage?: UsageInfo | null;
  /** Live buffers of the in-flight turn (ordered timeline + raw activities),
   * so switching back to a running conversation restores the streamed feed
   * instead of losing it until the turn finalizes. */
  liveTimeline?: TimelinePart[];
  liveActivities?: ActivityEvent[];
  /** The active conversation's post-it (color + picked emoji). */
  marker?: SessionMarker;
  /** How many older messages were withheld from `messages` — the webview only
   * gets a tail window of the transcript (heap protection). Drives the
   * "Show earlier messages" affordance. */
  historyTruncated?: number;
  /** Messages parked from this conversation's composer ("Save draft"), oldest
   * first — rendered as sticky notes; clicking one loads it back. */
  savedDrafts?: SavedDraft[];
}

/** A composer message parked with "Save draft": its text and images, kept per
 * conversation (persisted by the extension) until loaded back or deleted. */
export interface SavedDraft {
  id: string;
  text: string;
  /** Attached images as webview resource URIs (the extension stores the files
   * in its image cache and turns them back into base64 when sent). */
  images?: string[];
  /** Epoch ms when it was saved. */
  createdAt: number;
}
