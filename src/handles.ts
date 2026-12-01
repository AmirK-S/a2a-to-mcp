/**
 * Handle table for stateful MCP tools.
 *
 * The bridge never hands an A2A task id or context id to an MCP client. It
 * mints an opaque handle, keeps the real reference in memory for a bounded
 * time, and answers an explicit error once the handle has expired, as MCP
 * 2026-07-28 asks of stateful tools.
 */
import { createHash, randomBytes } from "node:crypto";

/** Owner of every handle minted for a caller that sent no Authorization header. */
export const ANONYMOUS_CALLER = "anonymous";

/**
 * Who a request comes from, for the purpose of handle ownership: a hash of
 * its Authorization header, or ANONYMOUS_CALLER when it carries none. The
 * bridge does not verify the credential; it only refuses a handle presented
 * under a credential other than the one it was minted for. Callers that send
 * no credential cannot be told apart and share one owner.
 */
export function callerOf(headers: Headers | undefined): string {
  const credential = headers?.get("authorization");
  if (credential === null || credential === undefined || credential === "") {
    return ANONYMOUS_CALLER;
  }
  return `sha256:${createHash("sha256").update(credential).digest("hex")}`;
}

/** Raised when a handle was never minted, or was deleted. */
export class UnknownHandleError extends Error {
  readonly handle: string;

  constructor(handle: string) {
    super(`Unknown handle ${JSON.stringify(handle)}: it was never minted, or it was deleted.`);
    this.name = "UnknownHandleError";
    this.handle = handle;
  }
}

/** Raised when a handle exists but its lifetime has elapsed. */
export class HandleExpiredError extends Error {
  readonly handle: string;

  constructor(handle: string, ttlMs: number) {
    super(
      `Handle ${JSON.stringify(handle)} has expired after ${ttlMs} ms of inactivity. ` +
        "Start again from the call that produced it.",
    );
    this.name = "HandleExpiredError";
    this.handle = handle;
  }
}

export interface HandleTableOptions {
  /**
   * Lifetime of a handle, restarted by touch and by minting again for the
   * same idempotency key. Must be strictly positive.
   */
  ttlMs: number;
  /** Clock, injectable for tests. Defaults to Date.now. */
  now?: () => number;
  /** Handle prefix, so handles are recognisable in a transcript. */
  prefix?: string;
}

interface HandleEntry<T> {
  value: T;
  expiresAt: number;
  /** The idempotency key this entry was minted for, if any. */
  key: string | undefined;
}

/** Bytes of randomness behind a handle: 16 bytes give 22 base64url chars. */
const HANDLE_BYTES = 16;

export class HandleTable<T> {
  readonly #entries = new Map<string, HandleEntry<T>>();
  readonly #byKey = new Map<string, string>();
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #prefix: string;

  constructor(options: HandleTableOptions) {
    if (!Number.isFinite(options.ttlMs) || options.ttlMs <= 0) {
      throw new RangeError(`ttlMs must be a positive number of milliseconds, received ${options.ttlMs}.`);
    }
    this.#ttlMs = options.ttlMs;
    this.#now = options.now ?? Date.now;
    this.#prefix = options.prefix ?? "h";
  }

  /** Mints a fresh handle for a value. Two calls never collide. */
  mint(value: T): string {
    return this.#insert(value, undefined);
  }

  /**
   * Mints a handle for a value under an idempotency key. The same key gives
   * back the same handle as long as that handle is neither expired nor
   * deleted; the stored value is refreshed either way.
   *
   * Minting again for a live key counts as a use, so the lifetime restarts
   * exactly as touch restarts it. That is what makes one retention sentence
   * true of both tables: a context handle is re-minted on every reply that
   * carries it, so a conversation still going never expires under the client.
   */
  mintFor(key: string, value: T): string {
    const existing = this.#byKey.get(key);
    if (existing !== undefined) {
      const entry = this.#entries.get(existing);
      if (entry !== undefined && !this.#isExpired(entry)) {
        entry.value = value;
        entry.expiresAt = this.#now() + this.#ttlMs;
        return existing;
      }
      this.#forget(existing);
    }
    return this.#insert(value, key);
  }

  /**
   * Resolves a handle to its value. Does not extend the lifetime. A value the
   * accept predicate refuses is reported as unknown, before any expiry check,
   * so a refused caller cannot tell a live handle from an expired one.
   */
  resolve(handle: string, accept?: (value: T) => boolean): T {
    const entry = this.#entries.get(handle);
    if (entry === undefined || (accept !== undefined && !accept(entry.value))) {
      throw new UnknownHandleError(handle);
    }
    if (this.#isExpired(entry)) {
      throw new HandleExpiredError(handle, this.#ttlMs);
    }
    return entry.value;
  }

  /** Restarts the lifetime of a handle from now. */
  touch(handle: string): void {
    const entry = this.#entries.get(handle);
    if (entry === undefined) {
      throw new UnknownHandleError(handle);
    }
    if (this.#isExpired(entry)) {
      throw new HandleExpiredError(handle, this.#ttlMs);
    }
    entry.expiresAt = this.#now() + this.#ttlMs;
  }

  /** Milliseconds left before expiry, 0 for an expired or unknown handle. */
  remainingMs(handle: string): number {
    const entry = this.#entries.get(handle);
    if (entry === undefined) {
      return 0;
    }
    return Math.max(0, entry.expiresAt - this.#now());
  }

  /** Drops every expired entry and returns how many were dropped. */
  sweep(): number {
    let dropped = 0;
    for (const [handle, entry] of this.#entries) {
      if (this.#isExpired(entry)) {
        this.#forget(handle);
        dropped += 1;
      }
    }
    return dropped;
  }

  /** Drops one handle. True when it was there. */
  delete(handle: string): boolean {
    if (!this.#entries.has(handle)) {
      return false;
    }
    this.#forget(handle);
    return true;
  }

  /** Number of entries held, expired ones included until the next sweep. */
  get size(): number {
    return this.#entries.size;
  }

  /** One sentence about retention, meant for a tool description. */
  describeRetention(): string {
    return (
      `Handles live in memory for ${formatDuration(this.#ttlMs)} after their last use; ` +
      "an expired handle returns an explicit error."
    );
  }

  #insert(value: T, key: string | undefined): string {
    const handle = this.#newHandle();
    this.#entries.set(handle, { value, expiresAt: this.#now() + this.#ttlMs, key });
    if (key !== undefined) {
      this.#byKey.set(key, handle);
    }
    return handle;
  }

  #newHandle(): string {
    let handle = `${this.#prefix}_${randomBytes(HANDLE_BYTES).toString("base64url")}`;
    while (this.#entries.has(handle)) {
      handle = `${this.#prefix}_${randomBytes(HANDLE_BYTES).toString("base64url")}`;
    }
    return handle;
  }

  #forget(handle: string): void {
    const entry = this.#entries.get(handle);
    if (entry?.key !== undefined && this.#byKey.get(entry.key) === handle) {
      this.#byKey.delete(entry.key);
    }
    this.#entries.delete(handle);
  }

  #isExpired(entry: HandleEntry<T>): boolean {
    return this.#now() >= entry.expiresAt;
  }
}

function formatDuration(ttlMs: number): string {
  // Under two minutes, seconds read better and stay plural: a one minute TTL
  // rendered as "1 minute" is worse than "60 seconds" in a tool description.
  if (ttlMs >= 120_000) {
    const minutes = round(ttlMs / 60_000);
    return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  }
  const seconds = round(ttlMs / 1_000);
  return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}
