import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import type { UsageInfo } from "../shared/types";

/**
 * Subscription-usage readings shared by every VS Code window: one small JSON
 * file per account under `<globalStorage>/usage-cache/`, plus a per-account
 * lock file held only while one window fetches.
 *
 * Why it exists: GET /api/oauth/usage is rate-limited per account, and every
 * window used to poll it on its own (180s timer + tab switch + turn end + a
 * fetch of EVERY account on each account switch). With several windows open
 * that tripped 429s, and a failed fetch was posted as "no usage" — so the
 * composer bars vanished, typically right after an account switch. Here:
 *  - a failed fetch never erases the last good reading (the bars keep it and
 *    say how old it is),
 *  - windows reuse each other's recent readings and respect each other's
 *    back-off, so the endpoint sees about one request per account per
 *    interval no matter how many windows are open.
 */

const SEC = 1000;
const MIN = 60 * SEC;
/** A lock older than this belongs to a fetch that died with its window
 * (fetches time out well before it), so it may be taken over. */
const LOCK_STALE_MS = 45 * SEC;
/** Never trust a server-sent Retry-After beyond this. */
const MAX_RETRY_AFTER_MS = 60 * MIN;

export type UsageFetchResult =
  | { ok: true; usage: UsageInfo }
  | {
      ok: false;
      /** HTTP status when the server answered; absent for network errors. */
      status?: number;
      /** Parsed Retry-After, when the server sent one. */
      retryAfterMs?: number;
      error: string;
    };

export interface UsageCacheEntry {
  /** Last good reading; null when none has succeeded yet. */
  usage: UsageInfo | null;
  /** When `usage` was fetched (epoch ms); 0 when never. */
  fetchedAt: number;
  /** No fetch before this (epoch ms) — set by a failure. */
  backoffUntil?: number;
  /** What the back-off is for: "auth" (401/403), "rate" (429), "other". */
  backoffKind?: "auth" | "rate" | "other";
  /** Consecutive failures — drives the exponential back-off. */
  failures?: number;
  /** Why the most recent attempt failed; cleared by a success. */
  lastError?: string;
  /** Fingerprint of the token a 401/403 came back for. A different token
   * (the CLI refreshed it, or the user re-logged in) lifts that back-off. */
  rejectedTag?: string;
}

export type UsageRefreshOutcome =
  | { outcome: "ok" }
  | { outcome: "failed"; error: string; retryInMs: number }
  | { outcome: "skipped"; reason: "fresh" | "backoff" | "busy" };

/** Short, non-reversible fingerprint of a bearer token (sha256 prefix). */
export function tokenTag(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex").slice(0, 12);
}

/** Retry-After is either delta-seconds or an HTTP date. */
export function parseRetryAfter(
  value: string | string[] | undefined,
  now = Date.now()
): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (!raw) {
    return undefined;
  }
  const secs = Number(raw);
  if (Number.isFinite(secs)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, secs * SEC));
  }
  const at = Date.parse(raw);
  return Number.isFinite(at)
    ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, at - now))
    : undefined;
}

/** How long to leave an account alone after a failed fetch. */
export function backoffFor(
  kind: "auth" | "rate" | "other",
  failures: number,
  retryAfterMs?: number
): number {
  const n = Math.max(0, failures - 1);
  switch (kind) {
    case "auth":
      // The token is rejected — retrying it changes nothing. A new token lifts
      // this early (see rejectedTag), so the wait only covers a stuck token.
      return 15 * MIN;
    case "rate":
      return Math.max(retryAfterMs ?? 0, Math.min(30 * MIN, 2 * MIN * 2 ** n));
    default:
      // Network blips and 5xx: recover quickly once the machine is back online.
      return Math.min(5 * MIN, 30 * SEC * 2 ** n);
  }
}

function kindOf(status: number | undefined): "auth" | "rate" | "other" {
  if (status === 401 || status === 403) {
    return "auth";
  }
  return status === 429 ? "rate" : "other";
}

export class UsageCache {
  constructor(private readonly dir: string) {}

  private fileFor(accountId: string): string {
    return path.join(this.dir, `${accountId.replace(/[^\w.-]/g, "_")}.json`);
  }

  private lockFor(accountId: string): string {
    return path.join(this.dir, `${accountId.replace(/[^\w.-]/g, "_")}.lock`);
  }

  read(accountId: string): UsageCacheEntry | undefined {
    try {
      const entry = JSON.parse(fs.readFileSync(this.fileFor(accountId), "utf8"));
      return entry && typeof entry === "object" ? entry : undefined;
    } catch {
      return undefined;
    }
  }

  /** What the bars should show: the last good reading, stamped with its age
   * and with why the latest refresh failed (if it did). A failure never hides
   * a reading. With no reading at all yet, a failure still comes through
   * (no buckets, just `lastError` + `retryAt`) so the UI can say why it's
   * empty instead of silently showing nothing. Null only when nothing is
   * known: never attempted, or no usage endpoint for the account. */
  display(accountId: string): UsageInfo | null {
    const entry = this.read(accountId);
    if (!entry) {
      return null;
    }
    const failure = entry.lastError
      ? { lastError: entry.lastError, retryAt: entry.backoffUntil }
      : {};
    if (!entry.usage) {
      return entry.lastError ? failure : null;
    }
    return { ...entry.usage, fetchedAt: entry.fetchedAt, ...failure };
  }

  /** Drop an account's reading — for a deliberate disconnect, a removal, or a
   * re-login that may have put a different account in the slot. */
  forget(accountId: string): void {
    try {
      fs.rmSync(this.fileFor(accountId), { force: true });
    } catch {
      /* already gone */
    }
  }

  private write(accountId: string, entry: UsageCacheEntry): void {
    const file = this.fileFor(accountId);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(entry));
      fs.renameSync(tmp, file); // atomic: other windows never read a torn file
    } catch {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  /** Exclusive-create the account's lock file: the cross-window mutex that
   * keeps two windows from fetching the same account at once. */
  private tryLock(accountId: string): boolean {
    const lock = this.lockFor(accountId);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch {
      return false;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.closeSync(fs.openSync(lock, "wx"));
        return true;
      } catch (err: any) {
        if (err?.code !== "EEXIST") {
          return false;
        }
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs < LOCK_STALE_MS) {
            return false; // another window is fetching right now
          }
          fs.rmSync(lock, { force: true }); // its owner died mid-fetch
        } catch {
          return false;
        }
      }
    }
    return false;
  }

  private unlock(accountId: string): void {
    try {
      fs.rmSync(this.lockFor(accountId), { force: true });
    } catch {
      /* ignore */
    }
  }

  private isDue(
    entry: UsageCacheEntry | undefined,
    maxAgeMs: number,
    tag: string | undefined,
    now: number
  ): "due" | "fresh" | "backoff" {
    if (!entry) {
      return "due";
    }
    if (entry.backoffUntil && entry.backoffUntil > now) {
      const tokenChanged =
        entry.backoffKind === "auth" && !!tag && entry.rejectedTag !== tag;
      if (!tokenChanged) {
        return "backoff";
      }
    }
    // A failure since the last good reading means that reading is older than
    // it should be — once any back-off has elapsed, refresh regardless of age.
    if (!entry.lastError && now - entry.fetchedAt < maxAgeMs) {
      return "fresh";
    }
    return "due";
  }

  /**
   * Fetch `accountId`'s usage via `fetcher` only if no window has a reading
   * younger than `maxAgeMs`, the account isn't backing off from a failure, and
   * no other window is fetching it right now. Records the result for every
   * window. `tag` fingerprints the token being used (see {@link tokenTag}).
   */
  async refresh(
    accountId: string,
    opts: { maxAgeMs: number; tag?: string },
    fetcher: () => Promise<UsageFetchResult>
  ): Promise<UsageRefreshOutcome> {
    const pre = this.isDue(this.read(accountId), opts.maxAgeMs, opts.tag, Date.now());
    if (pre !== "due") {
      return { outcome: "skipped", reason: pre };
    }
    if (!this.tryLock(accountId)) {
      return { outcome: "skipped", reason: "busy" };
    }
    try {
      // Double-check under the lock: another window may have finished a fetch
      // between our first read and taking the lock.
      const entry = this.read(accountId);
      const due = this.isDue(entry, opts.maxAgeMs, opts.tag, Date.now());
      if (due !== "due") {
        return { outcome: "skipped", reason: due };
      }
      const res = await fetcher();
      if (res.ok) {
        this.write(accountId, { usage: res.usage, fetchedAt: Date.now() });
        return { outcome: "ok" };
      }
      const kind = kindOf(res.status);
      // Count consecutive failures of the same kind; a different kind of
      // failure starts its own back-off from the beginning.
      const failures =
        entry?.backoffKind === kind ? (entry.failures ?? 0) + 1 : 1;
      const retryInMs = backoffFor(kind, failures, res.retryAfterMs);
      this.write(accountId, {
        usage: entry?.usage ?? null,
        fetchedAt: entry?.fetchedAt ?? 0,
        backoffUntil: Date.now() + retryInMs,
        backoffKind: kind,
        failures,
        lastError: res.error,
        ...(kind === "auth" && opts.tag ? { rejectedTag: opts.tag } : {}),
      });
      return { outcome: "failed", error: res.error, retryInMs };
    } finally {
      this.unlock(accountId);
    }
  }
}
