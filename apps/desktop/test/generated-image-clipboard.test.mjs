import assert from "node:assert/strict";
import test from "node:test";
import {
  copyGeneratedImageToClipboard,
  generatedImageDataUrlToBlob,
} from "../src/features/chat/transcript/generated-image-clipboard.mjs";

test("decodes supported generated image data URLs without changing their MIME type", async () => {
  const image = generatedImageDataUrlToBlob("data:image/jpeg;base64,aGVsbG8=");
  assert.equal(image.type, "image/jpeg");
  assert.equal(await image.text(), "hello");
});

test("copies PNG bytes as an image/png clipboard item", async () => {
  let written;
  const png = generatedImageDataUrlToBlob("data:image/png;base64,cG5n");
  await copyGeneratedImageToClipboard("data:image/png;base64,cG5n", {
    clipboard: { write: async (items) => { written = items; } },
    createItem: (items) => items,
  });
  assert.equal(written.length, 1);
  const copied = await written[0]["image/png"];
  assert.equal(copied.type, "image/png");
  assert.equal(await copied.text(), await png.text());
});

test("transcodes non-PNG generated images before writing to the clipboard", async () => {
  let receivedType;
  let clipboardItem;
  const expectedPng = new Blob(["converted"], { type: "image/png" });
  await copyGeneratedImageToClipboard("data:image/webp;base64,d2VicA==", {
    clipboard: { write: async (items) => { clipboardItem = items[0]; } },
    toPng: async (source) => {
      receivedType = source.type;
      return expectedPng;
    },
    createItem: (items) => items,
  });
  assert.equal(receivedType, "image/webp");
  assert.equal(await clipboardItem["image/png"], expectedPng);
});

test("rejects unsupported or malformed image data before clipboard access", async () => {
  let writes = 0;
  const clipboard = { write: async () => { writes += 1; } };
  await assert.rejects(
    copyGeneratedImageToClipboard("data:text/plain;base64,aGVsbG8=", { clipboard }),
    /unsupported generated image data/,
  );
  assert.equal(writes, 0);
});
