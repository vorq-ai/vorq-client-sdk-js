/**
 * SLA tier-name aliases and window pacing.
 *
 * The SDK accepts tier names (`"async"` / `"batch"`) or raw windows (`"1h"` /
 * `"24h"`) anywhere an SLA is taken, and normalizes to the raw window before
 * sending. Unknown strings pass through verbatim so a network-added window
 * needs no SDK update.
 *
 * `"sync"` is the zero-length window (`sla: 0`): a provider's own endpoint,
 * called directly (`syncEndpoint`). It names asks in the book and is never a
 * job's window.
 */

import { ValidationError } from "./errors.js";

const TIER_ALIASES: Readonly<Record<string, string>> = { sync: "0s", async: "1h", batch: "24h" };
const UNIT_SECONDS: Readonly<Record<string, number>> = { h: 3600, m: 60, s: 1 };

/**
 * The grammar, strictly: digits then one unit letter.
 *
 * Python reaches the same answer through `int(window[:-1])`, which additionally
 * accepts a leading sign, underscores and surrounding whitespace — and returns
 * a **negative** duration for `"-1h"`. All such spellings are junk no caller
 * writes; here they fall back to one hour rather than parsing, which is the
 * safer direction.
 */
const WINDOW_RE = /^(\d+)([hms])$/;

/** Resolve a tier alias to its raw window; pass everything else through. */
export function normalizeSla(value: string): string {
  // `Object.hasOwn`, not a bare index: an index reads through the prototype, so
  // `normalizeSla("toString")` would hand back a Function typed as a string.
  return Object.hasOwn(TIER_ALIASES, value) ? TIER_ALIASES[value]! : value;
}

/**
 * A job's window: the alias resolved, and a zero-length one refused before
 * anything is sent, so no order can be placed against a sync ask.
 */
export function jobWindow(value: string): string {
  const window = normalizeSla(value);
  if (slaSeconds(window) === 0) {
    throw new ValidationError(
      `${JSON.stringify(value)} is the sync tier, which is not a job tier: call the ` +
        "provider's endpoint from client.syncEndpoint(model), or submit with \"async\" or \"batch\"",
      { type: "invalid_request_error" },
    );
  }
  return window;
}

/** The tier names, by the window seconds a listed ask carries. */
const SECONDS_TIER: Readonly<Record<number, string>> = { 0: "sync", 3600: "async", 86400: "batch" };

/** The tier an ask's window is, or `null` for a window no tier names. */
export function tierOf(seconds: number): string | null {
  return Object.hasOwn(SECONDS_TIER, seconds) ? SECONDS_TIER[seconds]! : null;
}

/**
 * Duration of an SLA window in seconds. Accepts a raw window or a tier alias;
 * unparseable strings fall back to one hour.
 */
export function slaSeconds(window: string): number {
  const match = WINDOW_RE.exec(normalizeSla(window));
  if (match === null) return 3600;
  return Number(match[1]) * UNIT_SECONDS[match[2]!]!;
}

/**
 * The longest a window shorter than a day waits between two reads of one job.
 *
 * Sixty seconds, which is exactly what the `"1h"` window polls at (`3600 / 60`);
 * shorter windows poll faster, down to two seconds.
 */
export const MAX_POLL_INTERVAL_SECONDS = 60;

/**
 * The long-wait schedule: `[waited less than, interval]` in seconds, read top
 * down, and `BATCH_POLL_INTERVAL_SECONDS` once every bound is passed. Once a
 * minute for the first fifteen minutes, every three minutes for the rest of the
 * first hour, every ten minutes after it.
 *
 * Stepped by time spent waiting, never by the window: work that has not come
 * back in an hour is not about to, and a day of once-a-minute reads is 1440
 * requests where this spends 168. The loops clamp every sleep to what is left
 * of the timeout, so a long interval never sleeps past the deadline.
 */
export const BATCH_POLL_SCHEDULE: ReadonlyArray<readonly [number, number]> = [
  [900, 60],
  [3600, 180],
];
export const BATCH_POLL_INTERVAL_SECONDS = 600;

/** Windows this long are paced by the schedule above rather than by the window. */
const SCHEDULED_WINDOW_SECONDS = 86400;

/** Poll interval `elapsed` seconds into a wait, per `BATCH_POLL_SCHEDULE`. */
export function batchPollInterval(elapsed: number): number {
  for (const [bound, interval] of BATCH_POLL_SCHEDULE) {
    if (elapsed < bound) return interval;
  }
  return BATCH_POLL_INTERVAL_SECONDS;
}

/**
 * Poll interval for one job, `elapsed` seconds into the wait.
 *
 * A window of a day or longer follows `batchPollInterval`. A shorter one is
 * paced by the window — `slaSeconds / 60`, held in
 * `[2, MAX_POLL_INTERVAL_SECONDS]` seconds.
 */
export function pollInterval(window: string, elapsed: number): number {
  if (slaSeconds(window) >= SCHEDULED_WINDOW_SECONDS) return batchPollInterval(elapsed);
  return Math.min(Math.max(slaSeconds(window) / 60, 2), MAX_POLL_INTERVAL_SECONDS);
}

/** The two windows the tiers name, so a round trip comes back spelled as asked. */
const SECONDS_WINDOW: Readonly<Record<number, string>> = { 3600: "1h", 86400: "24h" };

/**
 * The window a job's `vorq.sla_secs` names, or `null` if unusable.
 *
 * **The job row carries seconds, not a window** — there is no `sla` string
 * anywhere on it. Reading a key the node does not send leaves the pacing
 * unknown, and an unknown pacing defaults to one hour: a re-attached `24h` job
 * would then be polled once a minute and given a one-hour timeout, so `result()`
 * would raise on a job that is running normally.
 */
export function windowFromSeconds(seconds: unknown): string | null {
  if (seconds === null || seconds === undefined) return null;
  if (typeof seconds === "object") return null;
  const parsed = Number(String(seconds));
  if (!Number.isInteger(parsed) || parsed <= 0) return null;
  // `Object.hasOwn`, never a bare index — the same rule `normalizeSla` applies
  // to `TIER_ALIASES` two functions up, and for the same reason: the table is
  // this package's own, but the **key** comes from the coordinator's
  // `vorq.sla_secs` and is any positive integer. Read bare,
  // `windowFromSeconds(12345)` returned whatever `Object.prototype[12345]`
  // held; a polluted `"1s"` gives `result()` a one-second timeout and raises
  // `WaitTimeout` on every job running normally on a non-standard window.
  return Object.hasOwn(SECONDS_WINDOW, parsed) ? SECONDS_WINDOW[parsed]! : `${parsed}s`;
}
