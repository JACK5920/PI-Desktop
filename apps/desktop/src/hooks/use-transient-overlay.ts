import { useCallback, useEffect } from "react";
import type { RefObject } from "react";
import { closeOverlay, openOverlay, unregisterOverlay } from "../lib/overlay-manager.mjs";

type UseTransientOverlayOptions = {
  id: string;
  open: boolean;
  setOpen: (open: boolean) => void;
  rootRef: RefObject<HTMLElement | null>;
  triggerRef: RefObject<HTMLElement | null>;
};

/** Binds component-local open state to the renderer-wide transient overlay. */
export function useTransientOverlay({ id, open, setOpen, rootRef, triggerRef }: UseTransientOverlayOptions) {
  const close = useCallback((_reason?: string) => setOpen(false), [setOpen]);
  const register = useCallback(() => {
    openOverlay({
      id,
      close,
      root: () => rootRef.current,
      trigger: () => triggerRef.current,
    });
  }, [close, id, rootRef, triggerRef]);

  useEffect(() => {
    if (open) register();
    else unregisterOverlay(id);
    return () => unregisterOverlay(id);
  }, [id, open, register]);

  const toggle = useCallback(() => {
    if (open) {
      closeOverlay(id);
      setOpen(false);
      return false;
    }
    register();
    setOpen(true);
    return true;
  }, [closeOverlay, id, open, register, setOpen]);

  return { close, register, toggle };
}
