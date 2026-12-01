import { createHash } from "node:crypto";
import sharp from "sharp";
import { expect, test } from "vitest";
import { fixture } from "../test/fixtures";
import { encodeAs, hashBuffer, processImage } from "./image-ingest";

test("hashBuffer is the sha256 hex of the input", async () => {
  const buf = await fixture("red.png");
  const expected = createHash("sha256").update(buf).digest("hex");
  expect(hashBuffer(buf)).toBe(expected);
});

test("processImage returns id, master with same mime, no original by default", async () => {
  const buf = await fixture("red.png");
  const r = await processImage(buf, false);
  expect(r).not.toBe(null);
  expect(r!.id).toBe(hashBuffer(buf));
  expect(r!.master.filetype).toBe("image/png");
  expect(r!.original).toBeUndefined();
  // master は valid な png
  const meta = await sharp(r!.master.data).metadata();
  expect(meta.format).toBe("png");
});

test("processImage strips exif from the master", async () => {
  const buf = await fixture("exif.jpg");
  // 入力には exif がある
  const inMeta = await sharp(buf).metadata();
  expect(inMeta.exif).toBeDefined();
  // master には無い
  const r = await processImage(buf, false);
  const outMeta = await sharp(r!.master.data).metadata();
  expect(outMeta.exif).toBeUndefined();
});

test("processImage keeps animation frames in the master", async () => {
  const buf = await fixture("anim.webp");
  const r = await processImage(buf, false);
  const meta = await sharp(r!.master.data, { animated: true }).metadata();
  expect(meta.pages).toBe(2);
});

test("processImage keeps animation frames in a gif master", async () => {
  const buf = await fixture("anim.gif");
  const r = await processImage(buf, false);
  const meta = await sharp(r!.master.data, { animated: true }).metadata();
  expect(meta.pages).toBe(2);
});

test("processImage keeps the original (verbatim) when keepOriginal is true", async () => {
  const buf = await fixture("red.png");
  const r = await processImage(buf, true);
  expect(r!.original).toBeDefined();
  expect(r!.original!.filetype).toBe("image/png");
  expect(Buffer.compare(r!.original!.data, buf)).toBe(0);
});

test("processImage returns null for an unsupported buffer", async () => {
  const r = await processImage(await fixture("notimage.txt"), false);
  expect(r).toBe(null);
});

// 半透明かつ EXIF 付きの静止画 AVIF
async function stillAvif(): Promise<Buffer> {
  return sharp({
    create: { width: 12, height: 8, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } },
  })
    .withExif({ IFD0: { Artist: "kuv" } })
    .avif()
    .toBuffer();
}

test("processImage re-encodes a still avif, stripping exif and keeping alpha", async () => {
  const buf = await stillAvif();
  expect((await sharp(buf).metadata()).exif).toBeDefined();
  const r = await processImage(buf, true);
  expect(r!.master.filetype).toBe("image/avif");
  const meta = await sharp(r!.master.data).metadata();
  expect(meta).toMatchObject({
    format: "heif",
    compression: "av1",
    width: 12,
    height: 8,
    hasAlpha: true,
  });
  expect(meta.exif).toBeUndefined();
  expect(r!.original!.filetype).toBe("image/avif");
  expect(Buffer.compare(r!.original!.data, buf)).toBe(0);
});

test("encodeAs uses quality 80 / effort 2 for avif only", async () => {
  const png = await sharp({
    create: {
      width: 64,
      height: 64,
      channels: 3,
      background: "black",
      noise: { type: "gaussian", mean: 128, sigma: 30 },
    },
  })
    .png()
    .toBuffer();
  const out = await encodeAs(sharp(png), "image/avif").toBuffer();
  const tuned = await sharp(png).avif({ quality: 80, effort: 2 }).toBuffer();
  const def = await sharp(png).avif().toBuffer();
  expect(Buffer.compare(out, tuned)).toBe(0);
  expect(Buffer.compare(out, def)).not.toBe(0);
});
