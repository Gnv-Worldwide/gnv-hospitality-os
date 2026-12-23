import {
  DEFAULT_SESSION_INACTIVITY_TIMEOUT_MS,
  DEFAULT_SESSION_WARNING_BEFORE_LOGOUT_MS,
  SESSION_REFRESH_THROTTLE_MS,
} from './session-config';

export const INACTIVITY_USER_EVENTS = [
  'mousemove',
  'mousedown',
  'pointerdown',
  'click',
  'keydown',
  'scroll',
  'touchstart',
  'wheel',
] as const;

export const LAST_ACTIVITY_STORAGE_PREFIX = 'hos_last_activity_v1:';
export const EXPLICIT_LOGOUT_STORAGE_KEY = 'hos_explicit_logout_v1';

export interface SessionStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface InactivityStateSnapshot {
  warningVisible: boolean;
  secondsRemaining: number;
  lastActivityAt: number;
  timedOut: boolean;
}

export interface SessionInactivityControllerOptions {
  userId: string;
  timeoutMs?: number;
  warningBeforeLogoutMs?: number;
  refreshThrottleMs?: number;
  serverExpiresAtMs?: number | null;
  now?: () => number;
  storage?: SessionStorageLike | null;
  onStateChange?: (state: InactivityStateSnapshot) => void;
  onRefreshSession?: () => Promise<boolean | void> | boolean | void;
  onTimeout?: () => Promise<void> | void;
}

export function getActivityStorageKey(userId: string): string {
  return `${LAST_ACTIVITY_STORAGE_PREFIX}${userId}`;
}

export function clearStoredSessionActivity(
  userId?: string | null,
  storage?: SessionStorageLike | null
): void {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!store) return;
  try {
    if (userId) {
      store.removeItem(getActivityStorageKey(userId));
    }
    store.setItem(EXPLICIT_LOGOUT_STORAGE_KEY, String(Date.now()));
  } catch {
    // Ignore restricted storage contexts
  }
}

export function recordFreshLoginActivity(
  userId?: string | null,
  storage?: SessionStorageLike | null,
  nowMs: number = Date.now()
): void {
  const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!store) return;
  try {
    store.removeItem(EXPLICIT_LOGOUT_STORAGE_KEY);
    if (userId) {
      store.setItem(getActivityStorageKey(userId), String(nowMs));
    }
  } catch {
    // Ignore restricted storage contexts
  }
}

/**
 * Pure, deterministic inactivity controller shared across all business portals.
 * Enforces an exact configurable inactivity timeout (default 5 minutes), triggers
 * a warning 60 seconds prior, throttles server session refreshes while actively used,
 * and preserves countdown state across browser reloads and section navigation.
 */
export class SessionInactivityController {
  private readonly userId: string;
  private readonly timeoutMs: number;
  private readonly warningMs: number;
  private readonly refreshThrottleMs: number;
  private readonly now: () => number;
  private readonly storage: SessionStorageLike | null;
  private readonly onStateChange?: (state: InactivityStateSnapshot) => void;
  private readonly onRefreshSession?: () => Promise<boolean | void> | boolean | void;
  private readonly onTimeout?: () => Promise<void> | void;

  private lastActivityAt: number;
  private lastRefreshRequestedAt = 0;
  private warningVisible = false;
  private timedOut = false;
  private started = false;
  private tickHandle: ReturnType<typeof setInterval> | null = null;

  constructor(options: SessionInactivityControllerOptions) {
    this.userId = options.userId;
    this.timeoutMs = Math.max(30_000, options.timeoutMs ?? DEFAULT_SESSION_INACTIVITY_TIMEOUT_MS);
    this.warningMs = Math.min(
      options.warningBeforeLogoutMs ?? DEFAULT_SESSION_WARNING_BEFORE_LOGOUT_MS,
      Math.max(5_000, Math.floor(this.timeoutMs / 2))
    );
    this.refreshThrottleMs = Math.max(5_000, options.refreshThrottleMs ?? SESSION_REFRESH_THROTTLE_MS);
    this.now = options.now ?? (() => Date.now());
    this.storage = options.storage ?? null;
    this.onStateChange = options.onStateChange;
    this.onRefreshSession = options.onRefreshSession;
    this.onTimeout = options.onTimeout;

    const currentNow = this.now();
    // Derive server-authoritative last activity only when serverExpiresAtMs is provided so an old
    // localStorage entry from an earlier logged-out session cannot prematurely trigger logout on fresh sign-in.
    const hasServerActivity =
      options.serverExpiresAtMs !== undefined &&
      options.serverExpiresAtMs !== null &&
      Number.isFinite(options.serverExpiresAtMs);
    const serverActivityMs = hasServerActivity ? options.serverExpiresAtMs! - this.timeoutMs : 0;

    let storedActivityMs = 0;
    if (this.storage && this.userId) {
      try {
        const raw = this.storage.getItem(getActivityStorageKey(this.userId));
        const parsed = raw ? Number(raw) : 0;
        if (Number.isFinite(parsed) && parsed > 0 && parsed <= currentNow + 5_000) {
          storedActivityMs = parsed;
        }
      } catch {
        storedActivityMs = 0;
      }
    }

    const initialActivity =
      storedActivityMs > 0 || hasServerActivity
        ? Math.max(storedActivityMs, serverActivityMs)
        : currentNow;
    this.lastActivityAt = Number.isFinite(initialActivity) && initialActivity > 0 ? initialActivity : currentNow;
    this.persistLastActivity();
    this.lastRefreshRequestedAt = hasServerActivity && serverActivityMs > 0 ? serverActivityMs : currentNow;
  }

  private persistLastActivity(): void {
    if (!this.storage || !this.userId) return;
    try {
      this.storage.setItem(getActivityStorageKey(this.userId), String(this.lastActivityAt));
    } catch {
      // Ignore storage quota / private mode failures
    }
  }

  private emitState(nowMs: number = this.now()): void {
    if (!this.onStateChange) return;
    const elapsed = Math.max(0, nowMs - this.lastActivityAt);
    const remainingMs = Math.max(0, this.timeoutMs - elapsed);
    this.onStateChange({
      warningVisible: this.warningVisible && !this.timedOut,
      secondsRemaining: Math.ceil(remainingMs / 1000),
      lastActivityAt: this.lastActivityAt,
      timedOut: this.timedOut,
    });
  }

  public getSnapshot(): InactivityStateSnapshot {
    const nowMs = this.now();
    const elapsed = Math.max(0, nowMs - this.lastActivityAt);
    const remainingMs = Math.max(0, this.timeoutMs - elapsed);
    return {
      warningVisible: this.warningVisible && !this.timedOut,
      secondsRemaining: Math.ceil(remainingMs / 1000),
      lastActivityAt: this.lastActivityAt,
      timedOut: this.timedOut,
    };
  }

  public start(): void {
    if (this.started) return;
    this.started = true;
    this.evaluate();
    this.tickHandle = setInterval(() => {
      this.evaluate();
    }, 1000);
  }

  public stop(): void {
    this.started = false;
    if (this.tickHandle) {
      clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
  }

  /**
   * Called on genuine user interaction (mouse movement, clicks, keyboard, scrolling, touch).
   * Once the 60s warning is visible, passive events do not silently dismiss it; the user must
   * explicitly click "Remain Logged In".
   */
  public recordUserActivity(): void {
    if (this.timedOut) return;
    if (this.warningVisible) return;

    const currentNow = this.now();
    this.lastActivityAt = currentNow;
    this.persistLastActivity();
    this.emitState(currentNow);

    if (currentNow - this.lastRefreshRequestedAt >= this.refreshThrottleMs) {
      this.lastRefreshRequestedAt = currentNow;
      void Promise.resolve(this.onRefreshSession?.()).catch(() => undefined);
    }
  }

  /**
   * Synchronizes activity timestamp pushed from another open browser tab for the same user.
   */
  public syncExternalActivity(timestampMs: number): void {
    if (this.timedOut || !Number.isFinite(timestampMs)) return;
    if (timestampMs > this.lastActivityAt) {
      this.lastActivityAt = timestampMs;
      this.warningVisible = false;
      this.lastRefreshRequestedAt = Math.max(this.lastRefreshRequestedAt, timestampMs);
      this.emitState();
    }
  }

  /**
   * Explicit "Remain Logged In" action from the warning prompt (resets both client timer and server TTL).
   */
  public async stayLoggedIn(): Promise<void> {
    if (this.timedOut) return;
    const currentNow = this.now();
    this.lastActivityAt = currentNow;
    this.warningVisible = false;
    this.lastRefreshRequestedAt = currentNow;
    this.persistLastActivity();
    this.emitState(currentNow);
    await Promise.resolve(this.onRefreshSession?.()).catch(() => undefined);
  }

  /**
   * Evaluates elapsed idle time and updates warning / timeout state.
   */
  public evaluate(): InactivityStateSnapshot {
    if (this.timedOut) {
      return this.getSnapshot();
    }
    const currentNow = this.now();
    const elapsed = Math.max(0, currentNow - this.lastActivityAt);
    const remainingMs = Math.max(0, this.timeoutMs - elapsed);

    if (remainingMs <= 0) {
      this.timedOut = true;
      this.warningVisible = false;
      this.stop();
      this.emitState(currentNow);
      void Promise.resolve(this.onTimeout?.()).catch(() => undefined);
      return this.getSnapshot();
    }

    const shouldWarn = remainingMs <= this.warningMs;
    this.warningVisible = shouldWarn;
    this.emitState(currentNow);
    return this.getSnapshot();
  }
}
