export function generatedImageDataUrlToBlob(dataUrl: string): Blob;
export function copyGeneratedImageToClipboard(
  dataUrl: string,
  dependencies?: {
    clipboard?: { write(items: unknown[]): Promise<void> };
    toPng?: (blob: Blob) => Promise<Blob>;
    createItem?: (items: Record<string, Promise<Blob>>) => unknown;
  },
): Promise<void>;
