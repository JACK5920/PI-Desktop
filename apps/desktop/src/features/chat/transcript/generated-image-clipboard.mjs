const IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/i;

export function generatedImageDataUrlToBlob(dataUrl) {
  const match = IMAGE_DATA_URL.exec(dataUrl);
  if (!match) throw new Error("unsupported generated image data");
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: match[1].toLowerCase() });
}

async function convertImageToPng(blob) {
  if (typeof createImageBitmap !== "function") {
    throw new Error("image clipboard conversion is unavailable");
  }
  const bitmap = await createImageBitmap(blob);
  try {
    if (typeof OffscreenCanvas === "function") {
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext("2d");
      if (!context) throw new Error("image clipboard canvas is unavailable");
      context.drawImage(bitmap, 0, 0);
      return await canvas.convertToBlob({ type: "image/png" });
    }
    if (typeof document === "undefined") {
      throw new Error("image clipboard canvas is unavailable");
    }
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("image clipboard canvas is unavailable");
    context.drawImage(bitmap, 0, 0);
    return await new Promise((resolve, reject) => {
      canvas.toBlob((result) => {
        if (result) resolve(result);
        else reject(new Error("image clipboard conversion failed"));
      }, "image/png");
    });
  } finally {
    bitmap.close?.();
  }
}

/** Copy a generated image as PNG. ClipboardItem receives a promise so the write
 * begins synchronously from the user's click while non-PNG sources transcode. */
export async function copyGeneratedImageToClipboard(dataUrl, dependencies = {}) {
  const clipboard = dependencies.clipboard ?? globalThis.navigator?.clipboard;
  if (typeof clipboard?.write !== "function") {
    throw new Error("image clipboard writing is unavailable");
  }
  const source = generatedImageDataUrlToBlob(dataUrl);
  const png = source.type === "image/png"
    ? Promise.resolve(source)
    : (dependencies.toPng ?? convertImageToPng)(source);
  const createItem = dependencies.createItem ?? ((items) => new ClipboardItem(items));
  const item = createItem({ "image/png": png });
  await clipboard.write([item]);
}
