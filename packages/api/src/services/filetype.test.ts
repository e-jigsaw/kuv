import sharp from "sharp";
import { expect, test } from "vitest";
import { fixture } from "../test/fixtures";
import { detectImageType } from "./filetype";

test("detects a still png as image/png, not animated", async () => {
  const r = await detectImageType(await fixture("red.png"));
  expect(r).toEqual({ mime: "image/png", animated: false });
});

test("detects a jpeg", async () => {
  const r = await detectImageType(await fixture("exif.jpg"));
  expect(r).toEqual({ mime: "image/jpeg", animated: false });
});

test("detects an animated webp", async () => {
  const r = await detectImageType(await fixture("anim.webp"));
  expect(r).toEqual({ mime: "image/webp", animated: true });
});

test("detects an animated gif", async () => {
  const r = await detectImageType(await fixture("anim.gif"));
  expect(r).toEqual({ mime: "image/gif", animated: true });
});

test("returns null for an unsupported (non-image) buffer", async () => {
  const r = await detectImageType(await fixture("notimage.txt"));
  expect(r).toBe(null);
});

test("returns null for a corrupt buffer that has PNG magic bytes but invalid body", async () => {
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const corrupt = Buffer.concat([pngMagic, Buffer.from("garbage-not-a-real-png-body")]);
  const r = await detectImageType(corrupt);
  expect(r).toBe(null);
});

test("detects a still webp as image/webp, not animated", async () => {
  const r = await detectImageType(await fixture("still.webp"));
  expect(r).toEqual({ mime: "image/webp", animated: false });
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

test("detects a still avif as image/avif, not animated", async () => {
  const r = await detectImageType(await stillAvif());
  expect(r).toEqual({ mime: "image/avif", animated: false });
});

test("returns null for an animated avif", async () => {
  const r = await detectImageType(await fixture("anim.avif"));
  expect(r).toBe(null);
});

test("returns null for a truncated avif", async () => {
  const still = await stillAvif();
  const r = await detectImageType(still.subarray(0, still.length - 20));
  expect(r).toBe(null);
});
