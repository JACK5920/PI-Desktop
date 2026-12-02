export type RendererGoneDetails = Readonly<{
  reason: string;
  exitCode: number;
}>;

export type RendererRecoveryDependencies = Readonly<{
  /** Stable per-BrowserWindow identity; crash budgets must not cross windows. */
  scopeId: string | number;
  isCurrentWindow: boolean;
  quitting: boolean;
  windowCloseAccepted: boolean;
  windowDestroyed: boolean;
  webContentsDestroyed: boolean;
  /** Rechecked when a cooldown timer fires. */
  isRecoveryScopeActive?: () => boolean;
  gpuFallbackMode: boolean;
  reload: () => void;
  restartWithoutGpu: () => void;
  showRepeatedCrashNotice: () => void;
  log: (details: RendererGoneDetails, action: RendererRecoveryAction) => void;
}>;

export type RendererRecoveryAction = "none" | "reload" | "gpu-fallback" | "stopped";

/**
 * Minimum milliseconds between automatic reloads. A renderer that crashes
 * again within this window is still reloaded, but the reload is delayed so
 * the process is not spinning in a tight crash loop.
 */
const CRASH_COOLDOWN_MS = 2_000;
const RECOVERY_WINDOW_MS = 60_000;
const MAX_RELOADS_PER_WINDOW = 2;

type RendererRecoveryScopeState = {
  lastReloadTimestamp: number;
  reloadTimestamps: number[];
  pendingReloadTimer: ReturnType<typeof setTimeout> | null;
};

/** Each BrowserWindow owns an independent cooldown, crash budget and timer. */
const recoveryScopes = new Map<string | number, RendererRecoveryScopeState>();

function stateForScope(scopeId: string | number): RendererRecoveryScopeState {
  const existing = recoveryScopes.get(scopeId);
  if (existing) return existing;
  const created: RendererRecoveryScopeState = {
    lastReloadTimestamp: 0,
    reloadTimestamps: [],
    pendingReloadTimer: null,
  };
  recoveryScopes.set(scopeId, created);
  return created;
}

function cancelPendingReload(state: RendererRecoveryScopeState): void {
  if (state.pendingReloadTimer) clearTimeout(state.pendingReloadTimer);
  state.pendingReloadTimer = null;
}

/** Remove a window's recovery state and cancel only its pending reload. */
export function clearRendererRecoveryScope(scopeId: string | number): void {
  const state = recoveryScopes.get(scopeId);
  if (!state) return;
  cancelPendingReload(state);
  recoveryScopes.delete(scopeId);
}

/**
 * Reset internal cooldown state. Exposed exclusively for deterministic tests;
 * production code must never call this.
 */
export function _resetCooldownForTest(): void {
  for (const state of recoveryScopes.values()) cancelPendingReload(state);
  recoveryScopes.clear();
}

/** Reload an unexpectedly exited renderer while its owning app window is live. */
export function recoverRendererAfterGone(
  details: RendererGoneDetails,
  dependencies: RendererRecoveryDependencies,
): boolean {
  const shouldReload =
    details.reason !== "clean-exit" &&
    dependencies.isCurrentWindow &&
    !dependencies.quitting &&
    !dependencies.windowCloseAccepted &&
    !dependencies.windowDestroyed &&
    !dependencies.webContentsDestroyed;

  if (!shouldReload) {
    dependencies.log(details, "none");
    return false;
  }

  const scope = stateForScope(dependencies.scopeId);
  const now = Date.now();
  scope.reloadTimestamps = scope.reloadTimestamps.filter(
    (timestamp) => now - timestamp < RECOVERY_WINDOW_MS,
  );
  if (scope.reloadTimestamps.length >= MAX_RELOADS_PER_WINDOW) {
    cancelPendingReload(scope);
    if (dependencies.gpuFallbackMode) {
      dependencies.log(details, "stopped");
      dependencies.showRepeatedCrashNotice();
      return false;
    }
    dependencies.log(details, "gpu-fallback");
    dependencies.restartWithoutGpu();
    return true;
  }

  const elapsed = now - scope.lastReloadTimestamp;
  scope.lastReloadTimestamp = now;
  scope.reloadTimestamps.push(now);

  if (elapsed < CRASH_COOLDOWN_MS) {
    // Delay the reload to avoid a tight crash loop. The timer is short
    // enough that the user sees a brief blank rather than a frozen app.
    cancelPendingReload(scope);
    scope.pendingReloadTimer = setTimeout(() => {
      scope.pendingReloadTimer = null;
      if (
        recoveryScopes.get(dependencies.scopeId) !== scope ||
        dependencies.isRecoveryScopeActive?.() === false
      ) {
        return;
      }
      dependencies.reload();
    }, CRASH_COOLDOWN_MS - elapsed);
  } else {
    dependencies.log(details, "reload");
    dependencies.reload();
    return true;
  }
  dependencies.log(details, "reload");
  return true;
}
