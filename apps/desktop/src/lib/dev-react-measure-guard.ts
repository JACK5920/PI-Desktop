/**
 * React 19 development DevTools tracks serialize full string props into
 * `performance.measure()` detail objects and keep every measure. Long
 * streaming messages can therefore accumulate substantial renderer memory.
 * Suppress only those development-only measures unless explicitly opted in.
 */

const REACT_COMPONENTS_TRACK = "Components \u269b";
const REACT_SCHEDULER_TRACK_GROUP = "Scheduler \u269b";
const REACT_MEASURE_PREFIX = "\u200b";

export const ENABLE_REACT_PERF_MEASURES_FLAG = "__PI_ENABLE_REACT_PERF_MEASURES__";

const installedGuards = new WeakMap<object, { restore: () => void }>();

export function isReactDevToolsMeasure(
  name: string,
  startOrMeasureOptions?: string | PerformanceMeasureOptions,
): boolean {
  if (!startOrMeasureOptions || typeof startOrMeasureOptions !== "object") return false;
  const detail = startOrMeasureOptions.detail;
  if (!detail || typeof detail !== "object") return false;
  const devtools = (detail as { devtools?: unknown }).devtools;
  if (!devtools || typeof devtools !== "object") return false;
  const { track, trackGroup } = devtools as { track?: unknown; trackGroup?: unknown };
  return track === REACT_COMPONENTS_TRACK ||
    trackGroup === REACT_SCHEDULER_TRACK_GROUP ||
    name.startsWith(REACT_MEASURE_PREFIX);
}

export function installDevReactMeasureGuard(
  perf: Pick<Performance, "measure"> | undefined = globalThis.performance,
  env: Record<string, unknown> = globalThis as Record<string, unknown>,
): () => void {
  if (!perf || typeof perf.measure !== "function") return () => {};
  const existing = installedGuards.get(perf);
  if (existing) return existing.restore;

  const originalMeasure = perf.measure;
  const assignMeasure = (fn: Performance["measure"]): boolean => {
    try {
      perf.measure = fn;
    } catch {
      try {
        Object.defineProperty(perf, "measure", {
          value: fn,
          configurable: true,
          writable: true,
        });
      } catch {
        return false;
      }
    }
    return perf.measure === fn;
  };

  function guardedMeasure(
    this: Performance,
    ...args: Parameters<Performance["measure"]>
  ): PerformanceMeasure {
    if (
      env[ENABLE_REACT_PERF_MEASURES_FLAG] !== true &&
      isReactDevToolsMeasure(args[0], args[1])
    ) {
      // React's development call sites ignore the returned measure.
      return undefined as unknown as PerformanceMeasure;
    }
    return originalMeasure.apply(this, args);
  }

  if (!assignMeasure(guardedMeasure as Performance["measure"])) return () => {};
  const restore = (): void => {
    if (perf.measure === guardedMeasure) assignMeasure(originalMeasure);
    installedGuards.delete(perf);
  };
  installedGuards.set(perf, { restore });
  return restore;
}
