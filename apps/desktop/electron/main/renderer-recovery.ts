export type RendererGoneDetails = Readonly<{
  reason: string;
  exitCode: number;
}>;

export type RendererRecoveryDependencies = Readonly<{
  isCurrentWindow: boolean;
  quitting: boolean;
  windowCloseAccepted: boolean;
  windowDestroyed: boolean;
  webContentsDestroyed: boolean;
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

/** Tracks bounded reload attempts and the one pending cooldown retry. */
let lastReloadTimestamp = 0;
let reloadTimestamps: number[] = [];
let pendingReloadTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Reset internal cooldown state. Exposed exclusively for deterministic tests;
 * production code must never call this.
 */
export function _resetCooldownForTest(): void {
  if (pendingReloadTimer) clearTimeout(pendingReloadTimer);
  pendingReloadTimer = null;
  lastReloadTimestamp = 0;
  reloadTimestamps = [];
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

  const now = Date.now();
  reloadTimestamps = reloadTimestamps.filter((timestamp) => now - timestamp < RECOVERY_WINDOW_MS);
  if (reloadTimestamps.length >= MAX_RELOADS_PER_WINDOW) {
    if (pendingReloadTimer) clearTimeout(pendingReloadTimer);
    pendingReloadTimer = null;
    if (dependencies.gpuFallbackMode) {
      dependencies.log(details, "stopped");
      dependencies.showRepeatedCrashNotice();
      return false;
    }
    dependencies.log(details, "gpu-fallback");
    dependencies.restartWithoutGpu();
    return true;
  }

  const elapsed = now - lastReloadTimestamp;
  lastReloadTimestamp = now;
  reloadTimestamps.push(now);

  if (elapsed < CRASH_COOLDOWN_MS) {
    // Delay the reload to avoid a tight crash loop. The timer is short
    // enough that the user sees a brief blank rather than a frozen app.
    if (pendingReloadTimer) clearTimeout(pendingReloadTimer);
    pendingReloadTimer = setTimeout(() => {
      pendingReloadTimer = null;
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
