/**
 * Small renderer-wide coordinator for transient overlays.
 *
 * Menus in the composer are rendered by separate React components, so local
 * `open` state alone cannot close a sibling menu.  This registry deliberately
 * keeps only one transient overlay active at a time. Persistent panes (work
 * panel, side chat, file preview, settings) do not register here.
 */

let activeOverlay = null;
let listenersInstalled = false;

function restoreFocus(overlay) {
  const trigger = overlay?.trigger?.();
  if (trigger && typeof trigger.focus === "function" && trigger.isConnected !== false) {
    queueMicrotask(() => trigger.focus());
  }
}

function closeActive(reason = "programmatic") {
  const overlay = activeOverlay;
  if (!overlay) return false;
  activeOverlay = null;
  overlay.close(reason);
  if (reason === "escape" || reason === "outside") restoreFocus(overlay);
  return true;
}

function onKeyDown(event) {
  if (event.key !== "Escape" || !activeOverlay) return;
  event.preventDefault();
  event.stopPropagation();
  closeActive("escape");
}

function onPointerDown(event) {
  const overlay = activeOverlay;
  if (!overlay || !(event.target instanceof Node)) return;
  const root = overlay.root?.();
  const trigger = overlay.trigger?.();
  if (overlay.contains?.(event.target) || root?.contains(event.target) || trigger?.contains(event.target)) return;
  closeActive("outside");
}

function installListeners() {
  if (listenersInstalled || typeof document === "undefined") return;
  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("pointerdown", onPointerDown, true);
  listenersInstalled = true;
}

function removeListenersIfIdle() {
  if (!listenersInstalled || activeOverlay || typeof document === "undefined") return;
  document.removeEventListener("keydown", onKeyDown, true);
  document.removeEventListener("pointerdown", onPointerDown, true);
  listenersInstalled = false;
}

/** Open a transient overlay and close any currently active sibling first. */
export function openOverlay(overlay) {
  if (!overlay || typeof overlay.id !== "string" || typeof overlay.close !== "function") return;
  const previous = activeOverlay;
  activeOverlay = overlay;
  installListeners();
  if (previous && previous.id !== overlay.id) previous.close("replaced");
}

/** Close the active overlay when it matches the caller. */
export function closeOverlay(id, reason = "programmatic") {
  if (!activeOverlay || activeOverlay.id !== id) return false;
  return closeActive(reason);
}

/** Forget a component after it unmounts or becomes closed. */
export function unregisterOverlay(id) {
  if (activeOverlay?.id === id) {
    activeOverlay = null;
    removeListenersIfIdle();
  }
}

export function getActiveOverlayId() {
  return activeOverlay?.id ?? null;
}

/** Test-only reset; harmless in production and useful for isolated DOM tests. */
export function resetOverlayManager() {
  activeOverlay = null;
  removeListenersIfIdle();
}
