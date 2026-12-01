import sharp from "sharp";
import { expect, test } from "vitest";
import { fixture } from "../test/fixtures";
import { stillAvif } from "../test/avif";
import { convertImage } from "./image-convert";

test("converts a png to a valid webp", async () => {
  const buf = await fixture("red.png");
  const out = await convertImage(buf, "image/webp");
  const meta = await sharp(out).metadata();
  expect(meta.format).toBe("webp");
});

test("keeps animation frames when converting animated webp to gif", async () => {
  const buf = await fixture("anim.webp");
  const out = await convertImage(buf, "image/gif");
  const meta = await sharp(out, { animated: true }).metadata();
  expect(meta.format).toBe("gif");
  expect(meta.pages).toBe(2);
});

test("flattens an animated gif to a still png (first frame)", async () => {
  const buf = await fixture("anim.gif");
  const out = await convertImage(buf, "image/png");
  const meta = await sharp(out).metadata();
  expect(meta.format).toBe("png");
  // 静止画になっている（pages 無し or 1）
  expect(meta.pages ?? 1).toBe(1);
});

test("flattens transparency onto white when converting to jpeg", async () => {
  // 半透明の赤 8x8 png
  const buf = await sharp({
    create: { width: 8, height: 8, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0 } },
  })
    .png()
    .toBuffer();
  const out = await convertImage(buf, "image/jpeg");
  const meta = await sharp(out).metadata();
  expect(meta.format).toBe("jpeg");
  // 完全透過の領域は白く flatten される（黒 0,0,0 ではなく 255 近傍）
  const { data } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
  expect(data[0]).toBeGreaterThan(200); // R
  expect(data[1]).toBeGreaterThan(200); // G
  expect(data[2]).toBeGreaterThan(200); // B
});

test("flattens an animated gif to a still jpeg (first frame)", async () => {
  const buf = await fixture("anim.gif");
  const out = await convertImage(buf, "image/jpeg");
  const meta = await sharp(out).metadata();
  expect(meta.format).toBe("jpeg");
  expect(meta.pages ?? 1).toBe(1);
});

test("converts a png to a valid avif", async () => {
  const out = await convertImage(await fixture("red.png"), "image/avif");
  const meta = await sharp(out).metadata();
  expect(meta.format).toBe("heif");
  expect(meta.compression).toBe("av1");
});

test.each([
  ["image/png", "png"],
  ["image/jpeg", "jpeg"],
  ["image/webp", "webp"],
  ["image/gif", "gif"],
] as const)("converts a still avif to %s", async (mime, format) => {
  const out = await convertImage(await stillAvif(), mime);
  expect((await sharp(out).metadata()).format).toBe(format);
});

test.each(["anim.webp", "anim.gif"])("flattens %s to a still avif (first frame)", async (name) => {
  const out = await convertImage(await fixture(name), "image/avif");
  const meta = await sharp(out).metadata();
  expect(meta.width).toBe(8);
  expect(meta.height).toBe(8);
});

async function plain(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 10, g: 120, b: 200 } },
  })
    .png()
    .toBuffer();
}

async function size(buf: Buffer) {
  const m = await sharp(buf).metadata();
  return [m.width, m.height];
}

test.each([
  [1000, 400, { w: 640 }, [640, 256]],
  [400, 1000, { w: 320 }, [320, 800]],
  [200, 100, { w: 640 }, [200, 100]],
  [1000, 400, { w: 320, fit: "square" }, [320, 320]],
  [400, 1000, { w: 320, fit: "square" }, [320, 320]],
  [1000, 400, { w: 640, fit: "square" }, [400, 400]],
  [400, 1000, { w: 640, fit: "square" }, [400, 400]],
  [200, 100, { w: 640, fit: "square" }, [100, 100]],
  [2000, 1, { w: 320, fit: "square" }, [1, 1]],
] as const)("resizes %ix%i with %j to %j", async (width, height, transform, expected) => {
  const out = await convertImage(await plain(width, height), "image/webp", transform);
  expect(await size(out)).toEqual(expected);
});

test("keeps at least one pixel of height for an extreme aspect ratio", async () => {
  const out = await convertImage(await plain(2000, 1), "image/webp", { w: 320 });
  const [w, h] = await size(out);
  expect(w).toBe(320);
  expect(h).toBeGreaterThanOrEqual(1);
});

async function stripes(vertical: boolean): Promise<Buffer> {
  const colors = [
    { r: 255, g: 0, b: 0 },
    { r: 0, g: 255, b: 0 },
    { r: 0, g: 0, b: 255 },
  ];
  const [width, height] = vertical ? [320, 960] : [960, 320];
  return sharp({
    create: { width, height, channels: 3, background: { r: 0, g: 0, b: 0 } },
  })
    .composite(
      colors.map((c, i) => ({
        input: { create: { width: 320, height: 320, channels: 3 as const, background: c } },
        left: vertical ? 0 : i * 320,
        top: vertical ? i * 320 : 0,
      })),
    )
    .png()
    .toBuffer();
}

test.each([
  ["landscape", false, [[10, 160], [160, 160], [309, 160]]],
  ["portrait", true, [[160, 10], [160, 160], [160, 309]]],
] as const)("square crop takes the center of a %s image", async (_name, vertical, points) => {
  const out = await convertImage(await stripes(vertical), "image/png", {
    w: 320,
    fit: "square",
  });
  const { data, info } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
  for (const [x, y] of points) {
    const i = (y * info.width + x) * info.channels;
    expect([data[i], data[i + 1], data[i + 2]]).toEqual([0, 255, 0]);
  }
});

test("q makes the output smaller at a lower value", async () => {
  const noise = await sharp({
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
  const q50 = await convertImage(noise, "image/webp", { q: 50 });
  const q90 = await convertImage(noise, "image/webp", { q: 90 });
  expect(await size(q50)).toEqual([64, 64]);
  expect(await size(q90)).toEqual([64, 64]);
  expect(q50.length).toBeLessThan(q90.length);
});

test.each(["anim.gif", "anim.webp"])("a transform flattens %s to a still", async (name) => {
  for (const mime of ["image/gif", "image/webp"] as const) {
    const out = await convertImage(await fixture(name), mime, { w: 320 });
    const meta = await sharp(out, { animated: true }).metadata();
    expect(meta.width).toBe(8);
    expect(meta.height).toBe(8);
    expect(meta.pages ?? 1).toBe(1);
  }
});

test("q alone flattens an animated webp to a still", async () => {
  const out = await convertImage(await fixture("anim.webp"), "image/webp", { q: 75 });
  const meta = await sharp(out, { animated: true }).metadata();
  expect(meta.width).toBe(8);
  expect(meta.height).toBe(8);
  expect(meta.pages ?? 1).toBe(1);
});

test("an empty transform behaves like no transform", async () => {
  const out = await convertImage(await fixture("anim.webp"), "image/gif", {});
  expect((await sharp(out, { animated: true }).metadata()).pages).toBe(2);
});

test("a transform still flattens transparency onto white for jpeg", async () => {
  const buf = await sharp({
    create: { width: 8, height: 8, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0 } },
  })
    .png()
    .toBuffer();
  const out = await convertImage(buf, "image/jpeg", { w: 320 });
  const { data } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
  expect(data[0]).toBeGreaterThan(200);
  expect(data[1]).toBeGreaterThan(200);
  expect(data[2]).toBeGreaterThan(200);
});

// 保存上は 800x400、EXIF の向きは 6（表示時に時計回り 90 度）の JPEG。200px 角のブロックを並べる。
//   保存上:               表示:
//   黒 | 赤 | 緑 | 黄      黒 黒
//   黒 | 青 | 白 | 黄      青 赤
//                          白 緑
//                          黄 黄
async function orientation6(): Promise<Buffer> {
  const rows = [
    ["#000000", "#ff0000", "#00ff00", "#ffff00"],
    ["#000000", "#0000ff", "#ffffff", "#ffff00"],
  ];
  return sharp({ create: { width: 800, height: 400, channels: 3, background: "#000000" } })
    .composite(
      rows.flatMap((row, y) =>
        row.map((background, x) => ({
          input: { create: { width: 200, height: 200, channels: 3 as const, background } },
          left: x * 200,
          top: y * 200,
        })),
      ),
    )
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();
}

// 四隅から 10px 内側の色を、左上・右上・左下・右下の順に返す（非可逆圧縮の誤差は 2 値化で吸収する）
async function corners(buf: Buffer): Promise<string[]> {
  const names: Record<string, string> = {
    "000": "black",
    "100": "red",
    "010": "green",
    "001": "blue",
    "110": "yellow",
    "111": "white",
  };
  const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
  const right = info.width - 11;
  const bottom = info.height - 11;
  return [[10, 10], [right, 10], [10, bottom], [right, bottom]].map(([x, y]) => {
    const i = (y! * info.width + x!) * info.channels;
    const bits = [0, 1, 2].map((c) => (data[i + c]! > 127 ? "1" : "0")).join("");
    return names[bits] ?? bits;
  });
}

test.each([
  ["w", { w: 320 }, [320, 640], ["black", "black", "yellow", "yellow"]],
  // 幅の上限は表示の向き（幅 400）にかかるので、縮小されない
  ["w above the upright width", { w: 640 }, [400, 800], ["black", "black", "yellow", "yellow"]],
  ["q", { q: 75 }, [400, 800], ["black", "black", "yellow", "yellow"]],
  // 表示の向きの中央を切り抜くので、上下の黒と黄は残らない
  ["square", { w: 320, fit: "square" }, [320, 320], ["blue", "red", "white", "green"]],
  ["square above the short side", { w: 640, fit: "square" }, [400, 400], ["blue", "red", "white", "green"]],
] as const)("applies the EXIF orientation with %s", async (_name, transform, dims, colors) => {
  const input = await orientation6();
  expect(await sharp(input).metadata()).toMatchObject({ width: 800, height: 400, orientation: 6 });
  const out = await convertImage(input, "image/webp", transform);
  expect(await size(out)).toEqual(dims);
  expect(await corners(out)).toEqual(colors);
  // 向きのタグが残ると、ブラウザでもう一度回転してしまう
  expect((await sharp(out).metadata()).orientation).toBeUndefined();
});

test.each([
  ["no transform", undefined],
  ["an empty transform", {}],
])("does not apply the EXIF orientation with %s", async (_name, transform) => {
  const out = await convertImage(await orientation6(), "image/webp", transform);
  expect(await size(out)).toEqual([800, 400]);
  expect(await corners(out)).toEqual(["black", "yellow", "black", "yellow"]);
  expect((await sharp(out).metadata()).orientation).toBeUndefined();
});
