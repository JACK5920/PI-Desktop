export type SendableMainFrame = Readonly<{
  isDestroyed?: () => boolean;
}>;

export type SendableWebContents = Readonly<{
  isDestroyed: () => boolean;
  isCrashed?: () => boolean;
  mainFrame?: SendableMainFrame | null;
  send: (channel: string, ...args: unknown[]) => void;
}>;

export type SendableWindow = Readonly<{
  isDestroyed: () => boolean;
  webContents: SendableWebContents;
}>;

/** Send only while the renderer's main frame is live; Electron can log frame
 * disposal errors directly to stderr even when webContents.send is caught. */
export function sendToLiveRenderer(
  window: SendableWindow | null | undefined,
  channel: string,
  payload: unknown,
): boolean {
  if (!window || window.isDestroyed()) return false;
  const contents = window.webContents;
  if (!contents || contents.isDestroyed() || contents.isCrashed?.()) return false;
  let mainFrame: SendableMainFrame | null | undefined;
  try {
    mainFrame = contents.mainFrame;
  } catch {
    return false;
  }
  if (!mainFrame || mainFrame.isDestroyed?.()) return false;
  try {
    contents.send(channel, payload);
    return true;
  } catch {
    return false;
  }
}
