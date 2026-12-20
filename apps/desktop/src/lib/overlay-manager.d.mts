export type OverlayReason = "escape" | "outside" | "replaced" | "programmatic";
export type OverlayRegistration = {
  id: string;
  close: (reason: OverlayReason) => void;
  root?: () => Node | null;
  trigger?: () => HTMLElement | null;
  contains?: (target: Node) => boolean;
};
export function openOverlay(overlay: OverlayRegistration): void;
export function closeOverlay(id: string, reason?: OverlayReason): boolean;
export function unregisterOverlay(id: string): void;
export function getActiveOverlayId(): string | null;
export function resetOverlayManager(): void;
