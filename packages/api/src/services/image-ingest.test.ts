import { createHash } from "node:crypto";
import sharp from "sharp";
import { afterEach, expect, test, vi } from "vitest";
import { fixture } from "../test/fixtures";
import { corruptedMdatAvif, stillAvif, truncatedAvif } from "../test/avif";
import { detectImageType } from "./filetype";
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

test("encodeAs passes the quality through to jpeg / webp / avif", async () => {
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
  for (const [mime, format] of [
    ["image/jpeg", "jpeg"],
    ["image/webp", "webp"],
  ] as const) {
    const out = await encodeAs(sharp(png), mime, 50).toBuffer();
    const expected = await sharp(png).toFormat(format, { quality: 50 }).toBuffer();
    expect(Buffer.compare(out, expected)).toBe(0);
  }
  const avif = await encodeAs(sharp(png), "image/avif", 50).toBuffer();
  const expectedAvif = await sharp(png).avif({ quality: 50, effort: 2 }).toBuffer();
  expect(Buffer.compare(avif, expectedAvif)).toBe(0);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// detectImageType は通るが、再エンコードでデコードに失敗する AVIF
test.each([
  ["10-bit avif", async () => fixture("still-10bit.avif")],
  ["avif truncated without exif", truncatedAvif],
  ["avif with a corrupted mdat", corruptedMdatAvif],
])("processImage returns null for an undecodable %s", async (_name, make) => {
  const buf = await make();
  // 再エンコードの経路まで進むことの確認
  expect(await detectImageType(buf)).toEqual({ mime: "image/avif", animated: false });
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await processImage(buf, false)).toBe(null);
  expect(spy).toHaveBeenCalledTimes(1);
});

test("processImage still throws when re-encoding a non-avif fails", async () => {
  const png = await fixture("red.png");
  const buf = png.subarray(0, png.length - 20);
  // 再エンコードの経路まで進むことの確認
  expect(await detectImageType(buf)).not.toBe(null);
  await expect(processImage(buf, false)).rejects.toThrow();
});
