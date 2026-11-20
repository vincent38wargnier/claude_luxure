import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { buildZip, type ZipFile } from "./zip";

/**
 * Conversation export: one .zip that lets anyone continue a conversation.
 *
 *   README.md          how to continue (Claude Code, Codex, any other agent)
 *   HANDOFF.md         brief for any agent CLI: read transcript.md, continue
 *   transcript.md      the whole conversation, readable (tool output trimmed)
 *   images/            images from the conversation, linked from the transcript
 *   meta.json          ids, model, dates, original folder
 *   session/…          the CLI's own session log — what `--resume` loads
 *   resume-*.sh        installs that log for the current folder, then resumes
 *
 * The transcript is rendered from the CLI's log, not from Luxure's render
 * cache: the log is the complete record (the cache keeps the last 400
 * messages) and it exists for conversations started outside Luxure too.
 */

export type ExportProvider = "claude" | "codex";

export interface ExportSource {
  provider: ExportProvider;
  sessionId: string;
  /** The CLI's session log: Claude JSONL or Codex rollout. */
  file: string;
  /** Claude: `<projects>/<slug>/<sessionId>/` (subagent logs, saved tool output). */
  sidecarDir?: string;
  /** Codex: the rollout's path under `$CODEX_HOME/sessions` (YYYY/MM/DD/…). */
  codexRelPath?: string;
}

export interface ExportOptions {
  title: string;
  summary?: string;
  /** Model picked in Luxure; only a fallback, the log's own model wins. */
  model?: string;
  effort?: string;
  mode?: string;
  exportedAt?: Date;
}

export interface ExportStats {
  userMessages: number;
  assistantTurns: number;
  toolCalls: number;
  images: number;
}

export interface ExportResult {
  zip: Buffer;
  /** The title used inside the export (falls back to the first message). */
  title: string;
  folderName: string;
  stats: ExportStats;
  /** Private-context entries blanked / dropped from the exported session log. */
  redactedEntries: number;
  droppedEntries: number;
}

// ───────────────────────────── Locating the log ─────────────────────────────

/** The CLI's project-folder slug: every non-alphanumeric character → "-". */
export function projectSlug(dir: string): string {
  return dir.replace(/[^a-zA-Z0-9]/g, "-");
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readDirSafe(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function unique<T>(items: (T | undefined | null | "")[]): T[] {
  return [...new Set(items.filter((x): x is T => !!x))];
}

/**
 * Find a Claude session log. Account config dirs symlink `projects` to
 * ~/.claude/projects, so the shared store covers every account. The folders the
 * conversation probably ran in are checked first; every other project dir is
 * scanned after (worktree conversations live under their worktree's slug).
 */
export function locateClaudeSession(
  sessionId: string,
  likelyCwds: (string | undefined)[]
): ExportSource | undefined {
  if (!/^[\w-]+$/.test(sessionId)) {
    return undefined;
  }
  const roots = unique<string>([
    process.env.CLAUDE_CONFIG_DIR && path.join(process.env.CLAUDE_CONFIG_DIR, "projects"),
    path.join(os.homedir(), ".claude", "projects"),
  ]);
  const inDir = (dir: string): ExportSource | undefined => {
    const file = path.join(dir, `${sessionId}.jsonl`);
    if (!isFile(file)) {
      return undefined;
    }
    const side = path.join(dir, sessionId);
    return {
      provider: "claude",
      sessionId,
      file,
      sidecarDir: isDir(side) ? side : undefined,
    };
  };
  for (const root of roots) {
    for (const cwd of unique<string>(likelyCwds)) {
      const hit = inDir(path.join(root, projectSlug(cwd)));
      if (hit) {
        return hit;
      }
    }
  }
  for (const root of roots) {
    for (const name of readDirSafe(root)) {
      const hit = inDir(path.join(root, name));
      if (hit) {
        return hit;
      }
    }
  }
  return undefined;
}

/** Find a Codex rollout (`sessions/YYYY/MM/DD/rollout-<ts>-<threadId>.jsonl`),
 * newest day first. */
export function locateCodexRollout(
  threadId: string,
  codexHomes: (string | undefined)[]
): ExportSource | undefined {
  if (!/^[\w-]+$/.test(threadId)) {
    return undefined;
  }
  const suffix = `-${threadId}.jsonl`;
  const desc = (dir: string) => readDirSafe(dir).sort().reverse();
  const homes = unique<string>([
    ...codexHomes,
    process.env.CODEX_HOME,
    path.join(os.homedir(), ".codex"),
  ]);
  for (const home of homes) {
    const root = path.join(home, "sessions");
    for (const y of desc(root)) {
      for (const m of desc(path.join(root, y))) {
        for (const d of desc(path.join(root, y, m))) {
          const name = readDirSafe(path.join(root, y, m, d)).find((n) => n.endsWith(suffix));
          if (name) {
            return {
              provider: "codex",
              sessionId: threadId,
              file: path.join(root, y, m, d, name),
              codexRelPath: [y, m, d, name].join("/"),
            };
          }
        }
      }
    }
  }
  return undefined;
}

// ──────────────────────── Private context (Claude log) ───────────────────────

/** Standalone snapshots of the full API request / system prompt. They carry no
 * `uuid`, so nothing in the conversation chain can point at them. */
const DROPPED_ENTRY_TYPES = new Set(["api-request-blob", "api-request-shape"]);

/** Attachments that hold the exporting machine's private context rather than
 * conversation: account email + git status, org id, CLAUDE.md files and the
 * memory index, the skill catalog, the system-prompt snapshot. */
const PRIVATE_ATTACHMENTS = new Set([
  "session_context",
  "credential_org",
  "instructions",
  "skill_listing",
  "prompt_snapshot",
]);

export const REDACTED = "[removed from export]";

/** Blank every string leaf except `type` discriminators, keeping the shape, so
 * the CLI still parses and renders the entry on resume. */
function redactStrings(value: unknown): unknown {
  if (typeof value === "string") {
    return REDACTED;
  }
  if (Array.isArray(value)) {
    return value.map(redactStrings);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = k === "type" ? v : redactStrings(v);
    }
    return out;
  }
  return value;
}

/**
 * Remove the exporting machine's private context from a Claude session log.
 * Entries are blanked in place, never removed, when they could be part of the
 * uuid/parentUuid chain — a missing link would truncate the conversation that
 * `--resume` loads.
 */
export function sanitizeClaudeLog(text: string): {
  text: string;
  redacted: number;
  dropped: number;
} {
  const out: string[] = [];
  let redacted = 0;
  let dropped = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      out.push(line);
      continue;
    }
    if (DROPPED_ENTRY_TYPES.has(entry?.type) && !entry.uuid) {
      dropped++;
      continue;
    }
    if (entry?.type === "attachment" && PRIVATE_ATTACHMENTS.has(entry.attachment?.type)) {
      entry.attachment = redactStrings(entry.attachment);
      if (entry.rendered != null) {
        entry.rendered = redactStrings(entry.rendered);
      }
      out.push(JSON.stringify(entry));
      redacted++;
      continue;
    }
    out.push(line);
  }
  return { text: out.length ? out.join("\n") + "\n" : "", redacted, dropped };
}

// ─────────────────────────────── Transcript ────────────────────────────────

const MAX_MESSAGE_CHARS = 30_000;
const MAX_TOOL_INPUT_CHARS = 4_000;
const MAX_TOOL_OUTPUT_CHARS = 3_000;
const MAX_THINKING_CHARS = 6_000;

function clip(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const head = Math.floor(max * 0.7);
  const tail = max - head;
  const omitted = (text.length - max).toLocaleString("en-US");
  return `${text.slice(0, head)}\n… [${omitted} characters trimmed; the full text is in the session log] …\n${text.slice(-tail)}`;
}

/** A code fence longer than any backtick run inside the text. */
function fence(text: string, lang = ""): string {
  let longest = 2;
  for (const m of text.matchAll(/`{3,}/g)) {
    longest = Math.max(longest, m[0].length);
  }
  const f = "`".repeat(longest + 1);
  return `${f}${lang}\n${text}\n${f}`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function details(summary: string, body: string): string {
  return `<details><summary>${escapeHtml(summary)}</summary>\n\n${body}\n\n</details>`;
}

function quote(text: string): string {
  return text
    .split("\n")
    .map((l) => (l ? `> ${l}` : ">"))
    .join("\n");
}

function formatTime(ts?: string): string {
  if (!ts) {
    return "";
  }
  const d = new Date(ts);
  if (isNaN(d.getTime())) {
    return "";
  }
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const LANG_BY_EXT: Record<string, string> = {
  ts: "ts", tsx: "tsx", js: "js", jsx: "jsx", mjs: "js", cjs: "js", py: "python",
  rb: "ruby", go: "go", rs: "rust", java: "java", kt: "kotlin", swift: "swift",
  c: "c", h: "c", cpp: "cpp", cs: "csharp", php: "php", sh: "bash", zsh: "bash",
  json: "json", yml: "yaml", yaml: "yaml", toml: "toml", md: "markdown",
  html: "html", css: "css", scss: "scss", sql: "sql", xml: "xml",
};

function langFor(file: unknown): string {
  const ext = typeof file === "string" ? file.split(".").pop()?.toLowerCase() : "";
  return (ext && LANG_BY_EXT[ext]) || "";
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function editDiff(oldText: unknown, newText: unknown): string {
  const minus = str(oldText).split("\n").map((l) => `- ${l}`);
  const plus = str(newText).split("\n").map((l) => `+ ${l}`);
  return [...minus, ...plus].join("\n");
}

/** How a tool call reads in the transcript: a one-line title plus, for tools
 * whose input is the point (commands, file writes, prompts), a code block. */
function describeTool(
  name: string,
  input: any
): { title: string; body?: string; lang?: string } {
  const inp = input && typeof input === "object" ? input : {};
  const code = (v: unknown) => `\`${str(v).replace(/`/g, "'")}\``;
  switch (name) {
    case "Bash":
      return {
        title: `Bash${inp.description ? ` — ${inp.description}` : ""}`,
        body: str(inp.command),
        lang: "bash",
      };
    case "Read": {
      const range =
        inp.offset || inp.limit
          ? ` (lines ${inp.offset ?? 1}–${(inp.offset ?? 1) + (inp.limit ?? 0)})`
          : "";
      return { title: `Read ${code(inp.file_path)}${range}` };
    }
    case "Write":
      return { title: `Write ${code(inp.file_path)}`, body: str(inp.content), lang: langFor(inp.file_path) };
    case "Edit":
      return { title: `Edit ${code(inp.file_path)}`, body: editDiff(inp.old_string, inp.new_string), lang: "diff" };
    case "MultiEdit":
      return {
        title: `Edit ${code(inp.file_path)}`,
        body: (Array.isArray(inp.edits) ? inp.edits : [])
          .map((e: any) => editDiff(e?.old_string, e?.new_string))
          .join("\n…\n"),
        lang: "diff",
      };
    case "Grep":
      return { title: `Grep ${code(inp.pattern)}${inp.path ? ` in ${code(inp.path)}` : ""}${inp.glob ? ` (${inp.glob})` : ""}` };
    case "Glob":
      return { title: `Glob ${code(inp.pattern)}${inp.path ? ` in ${code(inp.path)}` : ""}` };
    case "Agent":
    case "Task":
      return {
        title: `Agent — ${str(inp.description) || "subagent"}${inp.subagent_type ? ` (${inp.subagent_type})` : ""}`,
        body: str(inp.prompt),
      };
    case "WebFetch":
      return { title: `WebFetch ${str(inp.url)}`, body: str(inp.prompt) };
    case "WebSearch":
      return { title: `WebSearch “${str(inp.query)}”` };
    case "Skill":
      return { title: `Skill ${code(inp.skill)}${inp.args ? ` ${str(inp.args)}` : ""}` };
    case "TodoWrite":
      return {
        title: "Todo list",
        body: (Array.isArray(inp.todos) ? inp.todos : [])
          .map((t: any) => `[${t?.status === "completed" ? "x" : t?.status === "in_progress" ? "~" : " "}] ${str(t?.content)}`)
          .join("\n"),
      };
    // Codex tools
    case "exec_command":
    case "shell":
    case "local_shell": {
      const cmd = Array.isArray(inp.command) ? inp.command.join(" ") : str(inp.cmd) || str(inp.command);
      return { title: "Shell", body: cmd, lang: "bash" };
    }
    case "apply_patch":
      return { title: "Apply patch", body: typeof input === "string" ? input : str(inp.input) || str(inp.patch), lang: "diff" };
    case "exec":
      return { title: "Exec (script)", body: typeof input === "string" ? input : str(inp.code), lang: "js" };
    case "update_plan":
      return {
        title: "Plan",
        body: (Array.isArray(inp.plan) ? inp.plan : [])
          .map((s: any) => `[${s?.status === "completed" ? "x" : s?.status === "in_progress" ? "~" : " "}] ${str(s?.step)}`)
          .join("\n"),
      };
    default: {
      if (typeof input === "string") {
        return { title: name, body: input };
      }
      const json = input === undefined ? "" : JSON.stringify(input, null, 2);
      return { title: name, body: json && json !== "{}" ? json : undefined, lang: "json" };
    }
  }
}

interface LogInfo {
  cwd?: string;
  gitBranch?: string;
  model?: string;
  cliVersion?: string;
}

const IMAGE_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** Accumulates the Markdown transcript plus the image files it links to. */
class TranscriptWriter {
  private readonly parts: string[] = [];
  private section: "user" | "assistant" | null = null;
  private readonly toolLabels = new Map<string, string>();
  private readonly imageByHash = new Map<string, string>();
  readonly imageFiles: { rel: string; data: Buffer }[] = [];
  readonly stats: ExportStats = { userMessages: 0, assistantTurns: 0, toolCalls: 0, images: 0 };
  firstUserText = "";
  lastUserText = "";
  lastUserAt = "";
  lastAssistantText = "";
  firstAt = "";
  lastAt = "";

  private stamp(ts?: string): void {
    if (ts) {
      this.firstAt ||= ts;
      this.lastAt = ts;
    }
  }

  private push(...blocks: string[]): void {
    this.parts.push(...blocks.filter((b) => b !== ""));
  }

  image(base64: unknown, mediaType: unknown): string | undefined {
    if (typeof base64 !== "string" || !base64) {
      return undefined;
    }
    const data = Buffer.from(base64, "base64");
    if (data.length === 0) {
      return undefined;
    }
    const hash = crypto.createHash("sha1").update(data).digest("hex");
    let rel = this.imageByHash.get(hash);
    if (!rel) {
      const ext = IMAGE_EXT[str(mediaType).toLowerCase()] ?? "bin";
      rel = `images/img-${String(this.imageByHash.size + 1).padStart(3, "0")}.${ext}`;
      this.imageByHash.set(hash, rel);
      this.imageFiles.push({ rel, data });
      this.stats.images++;
    }
    return `![${path.posix.basename(rel)}](${rel})`;
  }

  dataUrlImage(url: unknown): string | undefined {
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(str(url));
    return m ? this.image(m[2], m[1]) : undefined;
  }

  user(text: string, ts?: string, images: string[] = []): void {
    const body = text.trim();
    if (!body && images.length === 0) {
      return;
    }
    this.section = "user";
    this.stats.userMessages++;
    const when = formatTime(ts);
    this.push(
      `## User${when ? ` · ${when}` : ""}`,
      body ? clip(body, MAX_MESSAGE_CHARS) : "",
      images.join("\n")
    );
    if (!this.firstUserText && body) {
      // A rewound conversation opens with Luxure's <previous_conversation>
      // seed; the user's own words follow it.
      const seedEnd = body.indexOf("</previous_conversation>");
      this.firstUserText = (seedEnd >= 0 ? body.slice(seedEnd + 24) : body).trim();
    }
    this.lastUserText = body || "(images only)";
    this.lastUserAt = ts ?? "";
    this.stamp(ts);
  }

  private ensureAssistant(ts?: string): void {
    if (this.section !== "assistant") {
      this.section = "assistant";
      this.stats.assistantTurns++;
      const when = formatTime(ts);
      this.push(`## Assistant${when ? ` · ${when}` : ""}`);
    }
    this.stamp(ts);
  }

  assistantText(text: string, ts?: string): void {
    const body = text.trim();
    if (!body) {
      return;
    }
    this.ensureAssistant(ts);
    this.push(clip(body, MAX_MESSAGE_CHARS));
    this.lastAssistantText = body;
  }

  thinking(text: string, ts?: string): void {
    if (!text.trim()) {
      return;
    }
    this.ensureAssistant(ts);
    this.push(details("Thinking", clip(text.trim(), MAX_THINKING_CHARS)));
  }

  toolCall(id: string | undefined, name: string, input: unknown, ts?: string): void {
    this.ensureAssistant(ts);
    this.stats.toolCalls++;
    const d = describeTool(name || "tool", input);
    if (id) {
      this.toolLabels.set(id, d.title);
    }
    this.push(
      `**Tool · ${d.title}**`,
      d.body?.trim() ? fence(clip(d.body, MAX_TOOL_INPUT_CHARS), d.lang ?? "") : ""
    );
  }

  toolResult(id: string | undefined, text: string, isError: boolean, images: string[], ts?: string): void {
    this.ensureAssistant(ts);
    const label = id ? this.toolLabels.get(id) : undefined;
    const lines = text ? text.split("\n").length : 0;
    const summary = `${isError ? "Error" : "Output"}${label ? ` — ${label.replace(/`/g, "")}` : ""}${
      lines > 1 ? ` (${lines} lines)` : ""
    }`;
    const body = [
      text.trim() ? fence(clip(text, MAX_TOOL_OUTPUT_CHARS)) : "_(no output)_",
      images.join("\n"),
    ]
      .filter(Boolean)
      .join("\n\n");
    this.push(details(summary.slice(0, 160), body));
  }

  note(text: string, ts?: string): void {
    this.stamp(ts);
    this.push(text);
  }

  divider(text: string): void {
    this.push("---", `*${text}*`);
  }

  body(): string {
    return this.parts.join("\n\n");
  }
}

/** Slash commands and local-command output arrive wrapped in CLI tags. */
function cleanClaudeUserText(text: string): string {
  const cmd = /<command-name>([\s\S]*?)<\/command-name>/.exec(text);
  if (cmd) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
    return `\`${cmd[1].trim()}${args ? ` ${args}` : ""}\``;
  }
  const out = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(text);
  if (out) {
    return fence(clip(out[1].trim(), MAX_TOOL_OUTPUT_CHARS));
  }
  return text;
}

function claudeResultParts(
  content: unknown,
  w: TranscriptWriter
): { text: string; images: string[] } {
  if (typeof content === "string") {
    return { text: content, images: [] };
  }
  const texts: string[] = [];
  const images: string[] = [];
  for (const b of Array.isArray(content) ? content : []) {
    if (b?.type === "text" && typeof b.text === "string") {
      texts.push(b.text);
    } else if (b?.type === "image" && b.source?.type === "base64") {
      const md = w.image(b.source.data, b.source.media_type);
      if (md) {
        images.push(md);
      }
    } else if (b?.type === "tool_reference") {
      texts.push(`[tool reference: ${str(b.tool_name) || "tool"}]`);
    }
  }
  return { text: texts.join("\n"), images };
}

const COMPACTED_NOTE =
  "Context compacted here: the turns above were summarized for the model.";

function renderClaudeLog(text: string, w: TranscriptWriter, info: LogInfo): void {
  for (const line of text.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    // Subagent turns live in their own logs; inline sidechains (older CLIs)
    // are not part of the main conversation either.
    if (!e || e.isSidechain) {
      continue;
    }
    if (typeof e.cwd === "string") {
      info.cwd = e.cwd;
    }
    if (typeof e.gitBranch === "string" && e.gitBranch) {
      info.gitBranch = e.gitBranch;
    }
    if (typeof e.version === "string") {
      info.cliVersion = e.version;
    }
    const ts: string | undefined = e.timestamp;

    if (e.type === "system" && e.subtype === "compact_boundary") {
      w.divider(COMPACTED_NOTE);
      continue;
    }

    if (e.type === "attachment" && e.attachment?.type === "queued_command") {
      const prompt = str(e.attachment.prompt);
      if (e.attachment.commandMode === "prompt") {
        w.user(prompt, ts); // typed while the agent was busy
      } else if (prompt.trim()) {
        w.note(details("Background task notification", fence(clip(prompt, MAX_TOOL_OUTPUT_CHARS))), ts);
      }
      continue;
    }

    if (e.type === "user") {
      if (e.isMeta) {
        continue;
      }
      const content = e.message?.content;
      if (e.isCompactSummary) {
        const t = typeof content === "string" ? content : claudeResultParts(content, w).text;
        w.note(details("Summary the model continued from", clip(t, MAX_MESSAGE_CHARS)), ts);
        continue;
      }
      if (typeof content === "string") {
        w.user(cleanClaudeUserText(content), ts);
        continue;
      }
      const texts: string[] = [];
      const images: string[] = [];
      for (const b of Array.isArray(content) ? content : []) {
        if (b?.type === "text" && typeof b.text === "string") {
          texts.push(b.text);
        } else if (b?.type === "image" && b.source?.type === "base64") {
          const md = w.image(b.source.data, b.source.media_type);
          if (md) {
            images.push(md);
          }
        } else if (b?.type === "tool_result") {
          const r = claudeResultParts(b.content, w);
          w.toolResult(b.tool_use_id, r.text, !!b.is_error, r.images, ts);
        }
      }
      const joined = texts.join("\n\n").trim();
      if (/^\[Request interrupted by user/.test(joined) && images.length === 0) {
        w.note("*Interrupted by the user.*", ts);
      } else if (joined || images.length) {
        w.user(cleanClaudeUserText(joined), ts, images);
      }
      continue;
    }

    if (e.type === "assistant") {
      const msg = e.message;
      if (!msg) {
        continue;
      }
      if (typeof msg.model === "string" && msg.model && msg.model !== "<synthetic>") {
        info.model = msg.model;
      }
      if (typeof msg.content === "string") {
        w.assistantText(msg.content, ts);
        continue;
      }
      for (const b of Array.isArray(msg.content) ? msg.content : []) {
        if (b?.type === "text" && typeof b.text === "string") {
          w.assistantText(b.text, ts);
        } else if (b?.type === "thinking" && typeof b.thinking === "string") {
          w.thinking(b.thinking, ts);
        } else if (b?.type === "tool_use") {
          w.toolCall(b.id, str(b.name), b.input, ts);
        }
      }
    }
  }
}

/** Codex prepends context to the first user message as whole-message XML
 * blocks (<environment_context>, plugin lists…) or AGENTS.md text. Luxure's
 * <previous_conversation> seed is real context and stays. */
function isInjectedCodexText(text: string): boolean {
  const s = text.trim();
  if (s.startsWith("# AGENTS.md instructions")) {
    return true;
  }
  const m = /^<([a-zA-Z_][\w-]*)[\s>]/.exec(s);
  if (!m || m[1] === "previous_conversation") {
    return false;
  }
  return s.endsWith(`</${m[1]}>`);
}

function renderCodexLog(text: string, w: TranscriptWriter, info: LogInfo): void {
  for (const line of text.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const p = e?.payload ?? {};
    const ts: string | undefined = e?.timestamp;
    switch (e?.type) {
      case "session_meta":
        info.cwd = str(p.cwd) || info.cwd;
        info.cliVersion = str(p.cli_version) || info.cliVersion;
        info.gitBranch = str(p.git?.branch) || info.gitBranch;
        break;
      case "turn_context":
        info.model = str(p.model) || info.model;
        info.cwd = str(p.cwd) || info.cwd;
        break;
      case "compacted":
        w.divider(COMPACTED_NOTE);
        break;
      case "response_item":
        renderCodexItem(p, w, ts);
        break;
    }
  }
}

function renderCodexItem(p: any, w: TranscriptWriter, ts?: string): void {
  switch (p.type) {
    case "message": {
      const parts: any[] = Array.isArray(p.content) ? p.content : [];
      if (p.role === "user") {
        const texts: string[] = [];
        const images: string[] = [];
        for (const c of parts) {
          if ((c?.type === "input_text" || c?.type === "text") && typeof c.text === "string") {
            if (!isInjectedCodexText(c.text)) {
              texts.push(c.text);
            }
          } else if (c?.type === "input_image") {
            const md = w.dataUrlImage(c.image_url);
            if (md) {
              images.push(md);
            }
          }
        }
        w.user(texts.join("\n\n"), ts, images);
      } else if (p.role === "assistant") {
        const t = parts
          .filter((c) => (c?.type === "output_text" || c?.type === "text") && typeof c.text === "string")
          .map((c) => c.text)
          .join("\n\n");
        w.assistantText(t, ts);
      }
      return;
    }
    case "reasoning": {
      const t = (Array.isArray(p.summary) ? p.summary : [])
        .map((s: any) => str(s?.text))
        .filter(Boolean)
        .join("\n\n");
      w.thinking(t, ts);
      return;
    }
    case "function_call": {
      let input: unknown = p.arguments;
      try {
        input = JSON.parse(str(p.arguments));
      } catch {
        /* keep the raw string */
      }
      w.toolCall(p.call_id, str(p.name), input, ts);
      return;
    }
    case "custom_tool_call":
      w.toolCall(p.call_id, str(p.name), p.input, ts);
      return;
    case "local_shell_call":
      w.toolCall(p.call_id ?? p.id, "local_shell", { command: p.action?.command }, ts);
      return;
    case "web_search_call":
      w.toolCall(p.id, "web_search", p.action ?? {}, ts);
      return;
    case "function_call_output":
    case "custom_tool_call_output":
    case "local_shell_call_output": {
      const out = p.output;
      const texts: string[] = [];
      const images: string[] = [];
      if (typeof out === "string") {
        texts.push(out);
      } else if (Array.isArray(out)) {
        for (const c of out) {
          if (typeof c?.text === "string") {
            texts.push(c.text);
          } else if (c?.type === "input_image") {
            const md = w.dataUrlImage(c.image_url);
            if (md) {
              images.push(md);
            }
          }
        }
      } else if (out && typeof out === "object") {
        texts.push(typeof out.content === "string" ? out.content : JSON.stringify(out, null, 2));
      }
      w.toolResult(p.call_id, texts.join("\n"), false, images, ts);
      return;
    }
  }
}

// ───────────────────────────── Bundle documents ─────────────────────────────

export function exportFolderName(title: string, sessionId: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 48)
    .replace(/-+$/, "");
  return `${slug || "conversation"}-${sessionId.slice(0, 8)}`;
}

function claudeResumeScript(sessionId: string): string {
  return `#!/bin/sh
# Continue this exported Claude Code conversation in the current folder.
#
#   cd /path/to/your/project
#   sh /path/to/this/folder/resume-claude.sh                 # install, then open it
#   sh /path/to/this/folder/resume-claude.sh --install-only  # just install it
#
# Claude Code only finds conversations stored for the folder it runs in, so the
# session is copied into that folder's store first.
set -eu

SESSION_ID='${sessionId}'
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SRC="$HERE/session/claude"
CONFIG_DIR="\${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
PROJECT_DIR=$(pwd -P)
SLUG=$(printf '%s' "$PROJECT_DIR" | sed 's/[^A-Za-z0-9]/-/g')
DEST="$CONFIG_DIR/projects/$SLUG"

mkdir -p "$DEST"
if [ -f "$DEST/$SESSION_ID.jsonl" ] && ! cmp -s "$SRC/$SESSION_ID.jsonl" "$DEST/$SESSION_ID.jsonl"; then
  echo "This folder already has its own copy of this conversation:"
  echo "  $DEST/$SESSION_ID.jsonl"
  echo "Keeping it (it may hold newer turns). Delete it and re-run to use the exported copy."
else
  cp "$SRC/$SESSION_ID.jsonl" "$DEST/$SESSION_ID.jsonl"
  if [ -d "$SRC/$SESSION_ID" ]; then
    mkdir -p "$DEST/$SESSION_ID"
    cp -R "$SRC/$SESSION_ID/." "$DEST/$SESSION_ID/"
  fi
  echo "Installed the conversation for $PROJECT_DIR"
fi

if [ "\${1:-}" = "--install-only" ]; then
  echo "Continue it with:  claude --resume $SESSION_ID"
  exit 0
fi
exec claude --resume "$SESSION_ID"
`;
}

function codexResumeScript(threadId: string, relPath: string): string {
  return `#!/bin/sh
# Continue this exported Codex conversation in the current folder.
#
#   cd /path/to/your/project
#   sh /path/to/this/folder/resume-codex.sh                 # install, then open it
#   sh /path/to/this/folder/resume-codex.sh --install-only  # just install it
set -eu

THREAD_ID='${threadId}'
REL='${relPath}'
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SRC="$HERE/session/codex/$REL"
CODEX_DIR="\${CODEX_HOME:-$HOME/.codex}"
DEST="$CODEX_DIR/sessions/$REL"

mkdir -p "$(dirname -- "$DEST")"
if [ -f "$DEST" ] && ! cmp -s "$SRC" "$DEST"; then
  echo "Codex already has its own copy of this conversation:"
  echo "  $DEST"
  echo "Keeping it (it may hold newer turns). Delete it and re-run to use the exported copy."
else
  cp "$SRC" "$DEST"
  echo "Installed the conversation into $CODEX_DIR"
fi

if [ "\${1:-}" = "--install-only" ]; then
  echo "Continue it with:  codex resume $THREAD_ID"
  exit 0
fi
exec codex resume -C "$(pwd -P)" "$THREAD_ID"
`;
}

interface DocContext {
  title: string;
  folder: string;
  src: ExportSource;
  opts: ExportOptions;
  info: LogInfo;
  w: TranscriptWriter;
  exportedAt: Date;
  redacted: number;
  dropped: number;
  hasSidecar: boolean;
}

function agentLabel(provider: ExportProvider): string {
  return provider === "claude" ? "Claude Code" : "Codex";
}

function rawLogPath(c: DocContext): string {
  return c.src.provider === "claude"
    ? `session/claude/${c.src.sessionId}.jsonl`
    : `session/codex/${c.src.codexRelPath}`;
}

function transcriptDoc(c: DocContext): string {
  const { w, info, opts, src } = c;
  const facts = [
    `- **Agent:** ${agentLabel(src.provider)}${info.model || opts.model ? ` · \`${info.model || opts.model}\`` : ""}`,
    info.cwd
      ? `- **Project folder (original machine):** \`${info.cwd}\`${info.gitBranch ? ` · branch \`${info.gitBranch}\`` : ""}`
      : "",
    w.firstAt ? `- **When:** ${formatTime(w.firstAt)} → ${formatTime(w.lastAt)}` : "",
    `- **Session id:** \`${src.sessionId}\``,
  ].filter(Boolean);
  return [
    `# ${c.title}`,
    facts.join("\n"),
    `> Long tool inputs and outputs are trimmed here. The complete record is the session log, \`${rawLogPath(c)}\`.`,
    "---",
    w.body() || "_(no messages)_",
    "",
  ].join("\n\n");
}

function handoffDoc(c: DocContext): string {
  const { w, info, opts, src } = c;
  const model = info.model || opts.model;
  const where = info.cwd
    ? `\`${info.cwd}\`${info.gitBranch ? ` (git branch \`${info.gitBranch}\`)` : ""}`
    : "a project folder";
  return [
    `# Handoff: ${c.title}`,
    `You're taking over a conversation between a user and an AI coding agent (${agentLabel(src.provider)}${model ? `, model \`${model}\`` : ""}). Treat it as your own conversation history and continue it.`,
    [
      "1. Read `transcript.md`, in the same folder as this file, in full. It has every user message, the agent's replies, the tools it ran and their output (long outputs are trimmed).",
      `2. The work happened in ${where} on the original machine. Map paths in the transcript to the current working directory, and check the current state of the files before relying on the transcript; they may have changed since.`,
      "3. Pick up where it stopped: finish the last request if it isn't done; otherwise tell the user where things stand and ask what's next. Don't redo work that's already done.",
    ].join("\n"),
    "## Where it stopped",
    `**Last user message**${w.lastUserAt ? ` (${formatTime(w.lastUserAt)})` : ""}:`,
    quote(clip(w.lastUserText || "(none)", 2_000)),
    "**Last agent reply:**",
    quote(clip(w.lastAssistantText || "(none)", 3_000)),
    "",
  ].join("\n\n");
}

function readmeDoc(c: DocContext): string {
  const { w, info, opts, src, folder } = c;
  const s = w.stats;
  const intro = `Exported from Claude Luxure on ${formatTime(c.exportedAt.toISOString())}. ${agentLabel(src.provider)} conversation: ${s.userMessages} user messages, ${s.assistantTurns} agent turns, ${s.toolCalls} tool calls.`;
  const rows: string[] = [
    "| File | What it is |",
    "| --- | --- |",
    "| `transcript.md` | The whole conversation, readable: messages, the tools the agent ran and their output (long outputs trimmed). |",
    "| `HANDOFF.md` | A brief any agent CLI can continue from. |",
    `| \`${rawLogPath(c)}\` | ${agentLabel(src.provider)}'s own session log, what \`${src.provider === "claude" ? "claude --resume" : "codex resume"}\` loads. |`,
  ];
  if (c.hasSidecar) {
    rows.push(`| \`session/claude/${src.sessionId}/\` | Subagent logs and saved tool outputs that belong to the session. |`);
  }
  rows.push(
    `| \`resume-${src.provider}.sh\` | Installs the session for the folder you run it from, then resumes it. |`
  );
  if (s.images > 0) {
    rows.push(`| \`images/\` | ${s.images} image${s.images === 1 ? "" : "s"} from the conversation, linked from the transcript. |`);
  }
  rows.push("| `meta.json` | Ids, model, dates and the original folder, machine-readable. |");

  const resume =
    src.provider === "claude"
      ? [
          "## Continue in Claude Code",
          "From the project folder you want to work in:",
          fence(`cd /path/to/your/project\nsh "/path/to/${folder}/resume-claude.sh"`, "sh"),
          `Claude Code only finds conversations stored for the folder it runs in, so the script copies the session into \`~/.claude/projects/<folder-slug>/\` and runs \`claude --resume ${src.sessionId}\`. Add \`--install-only\` to just install it.`,
          `By hand (or on Windows): copy \`session/claude/${src.sessionId}.jsonl\`${c.hasSidecar ? ` and the \`${src.sessionId}/\` folder` : ""} into \`~/.claude/projects/<folder-slug>/\`, where \`<folder-slug>\` is the project's absolute path with every character that isn't a letter or digit replaced by \`-\` (\`/Users/ana/app\` → \`-Users-ana-app\`). Then run \`claude --resume ${src.sessionId}\` in that folder.`,
          "With Claude Luxure: once installed, the conversation also shows up in History for a window opened on that folder.",
        ]
      : [
          "## Continue in Codex",
          "From the project folder you want to work in:",
          fence(`cd /path/to/your/project\nsh "/path/to/${folder}/resume-codex.sh"`, "sh"),
          `The script copies the rollout into \`~/.codex/sessions/${src.codexRelPath}\` and runs \`codex resume ${src.sessionId}\`. Add \`--install-only\` to just install it.`,
        ];

  const privacy =
    src.provider === "claude"
      ? `the session log no longer holds your account email and org id, your personal instructions (CLAUDE.md files and memory), your skill list or system-prompt snapshots (${c.redacted} entries blanked, ${c.dropped} dropped). Everything that is part of the conversation stays, including file contents the agent read and command output, so check \`transcript.md\` before you share it.`
      : "the rollout is exported as-is. It holds everything that is part of the conversation, including file contents the agent read and command output, so check `transcript.md` before you share it.";

  return [
    `# ${c.title}`,
    intro,
    opts.summary ? quote(opts.summary) : "",
    "## What's inside",
    rows.join("\n"),
    ...resume,
    "## Continue in any other agent (Codex, Gemini CLI, Cursor, …)",
    "Start the agent in your project folder and tell it:",
    quote(`Read /path/to/${folder}/HANDOFF.md and continue the conversation.`),
    "## Good to know",
    [
      info.cwd
        ? `- The conversation ran in \`${info.cwd}\`${info.gitBranch ? ` (branch \`${info.gitBranch}\`)` : ""} on the original machine. Paths in the transcript point there.`
        : "",
      "- The code itself is not in this export. Files the agent changed live in the project; share them separately (git).",
      `- **Privacy:** ${privacy}`,
    ]
      .filter(Boolean)
      .join("\n"),
  ]
    .filter((b) => b !== "")
    .join("\n\n") + "\n";
}

function metaDoc(c: DocContext): string {
  const { src, opts, info, w } = c;
  return (
    JSON.stringify(
      {
        format: "claude-luxure-conversation-export",
        version: 1,
        exportedAt: c.exportedAt.toISOString(),
        provider: src.provider,
        sessionId: src.sessionId,
        title: c.title,
        summary: opts.summary,
        model: info.model || opts.model,
        effort: opts.effort,
        mode: opts.mode,
        cliVersion: info.cliVersion,
        originalCwd: info.cwd,
        gitBranch: info.gitBranch,
        firstMessageAt: w.firstAt || undefined,
        lastMessageAt: w.lastAt || undefined,
        counts: w.stats,
        files: {
          transcript: "transcript.md",
          handoff: "HANDOFF.md",
          sessionLog: rawLogPath(c),
          resumeScript: `resume-${src.provider}.sh`,
        },
        privacy:
          src.provider === "claude"
            ? {
                blankedAttachmentTypes: [...PRIVATE_ATTACHMENTS],
                droppedEntryTypes: [...DROPPED_ENTRY_TYPES],
                blankedEntries: c.redacted,
                droppedEntries: c.dropped,
              }
            : undefined,
      },
      null,
      2
    ) + "\n"
  );
}

/** Every regular file under a directory (symlinks skipped), depth-limited. */
async function walkFiles(dir: string, depth = 0): Promise<string[]> {
  if (depth > 4) {
    return [];
  }
  const out: string[] = [];
  let entries: fs.Dirent[] = [];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...(await walkFiles(p, depth + 1)));
    } else if (ent.isFile()) {
      out.push(p);
    }
  }
  return out;
}

const MAX_EXPORT_BYTES = 1024 * 1024 * 1024;

/** A title from the first user message when the caller has none. */
function titleFromText(text: string): string {
  const line = text.split("\n").find((l) => l.trim())?.trim() ?? "";
  return line.length > 80 ? `${line.slice(0, 79).trimEnd()}…` : line;
}

export async function buildConversationExport(
  src: ExportSource,
  opts: ExportOptions
): Promise<ExportResult> {
  const exportedAt = opts.exportedAt ?? new Date();
  const raw = await fs.promises.readFile(src.file, "utf8");
  const w = new TranscriptWriter();
  const info: LogInfo = {};
  // Paths relative to the export folder, which is named once the title is known.
  const files: ZipFile[] = [];
  let redacted = 0;
  let dropped = 0;
  let total = Buffer.byteLength(raw);
  let hasSidecar = false;

  if (src.provider === "claude") {
    const clean = sanitizeClaudeLog(raw);
    redacted += clean.redacted;
    dropped += clean.dropped;
    renderClaudeLog(clean.text, w, info);
    files.push({ name: `session/claude/${src.sessionId}.jsonl`, data: clean.text });
    if (src.sidecarDir) {
      for (const file of await walkFiles(src.sidecarDir)) {
        const rel = path.relative(src.sidecarDir, file).split(path.sep).join("/");
        let data: Buffer | string = await fs.promises.readFile(file);
        total += data.length;
        if (total > MAX_EXPORT_BYTES) {
          throw new Error("This conversation is too large to export (over 1 GB).");
        }
        if (file.endsWith(".jsonl")) {
          const c = sanitizeClaudeLog(data.toString("utf8"));
          redacted += c.redacted;
          dropped += c.dropped;
          data = c.text;
        }
        files.push({ name: `session/claude/${src.sessionId}/${rel}`, data });
        hasSidecar = true;
      }
    }
    files.push({ name: "resume-claude.sh", data: claudeResumeScript(src.sessionId), mode: 0o755 });
  } else {
    renderCodexLog(raw, w, info);
    const rel = src.codexRelPath ?? path.basename(src.file);
    files.push({ name: `session/codex/${rel}`, data: raw });
    files.push({ name: "resume-codex.sh", data: codexResumeScript(src.sessionId, rel), mode: 0o755 });
  }

  const title = opts.title.trim() || titleFromText(w.firstUserText) || "Conversation";
  const folder = exportFolderName(title, src.sessionId);
  const ctx: DocContext = { title, folder, src, opts, info, w, exportedAt, redacted, dropped, hasSidecar };
  const all: ZipFile[] = [
    { name: "README.md", data: readmeDoc(ctx) },
    { name: "HANDOFF.md", data: handoffDoc(ctx) },
    { name: "transcript.md", data: transcriptDoc(ctx) },
    { name: "meta.json", data: metaDoc(ctx) },
    ...w.imageFiles.map((img) => ({ name: img.rel, data: img.data })),
    ...files,
  ];

  const zip = await buildZip(
    all.map((f) => ({ ...f, name: `${folder}/${f.name}`, mtime: exportedAt }))
  );
  return {
    zip,
    title,
    folderName: folder,
    stats: w.stats,
    redactedEntries: redacted,
    droppedEntries: dropped,
  };
}
