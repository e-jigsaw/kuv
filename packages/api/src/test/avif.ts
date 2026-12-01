import sharp from "sharp";

// 半透明の赤 12x8。EXIF (Artist "kuv") の有無を選べる静止画 AVIF
export async function stillAvif(opts: { exif?: boolean } = {}): Promise<Buffer> {
  const { exif = true } = opts;
  let pipeline = sharp({
    create: { width: 12, height: 8, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } },
  });
  if (exif) pipeline = pipeline.withExif({ IFD0: { Artist: "kuv" } });
  return pipeline.avif().toBuffer();
}

// EXIF なしの静止画 AVIF の末尾 20 バイトを削る
export async function truncatedAvif(): Promise<Buffer> {
  const buf = await stillAvif({ exif: false });
  return buf.subarray(0, buf.length - 20);
}

// EXIF なしの静止画 AVIF の mdat の中身だけを、長さを変えずに 0xff で潰す
export async function corruptedMdatAvif(): Promise<Buffer> {
  const buf = Buffer.from(await stillAvif({ exif: false }));
  const at = buf.indexOf("mdat", 0, "latin1");
  if (at < 4) throw new Error("mdat box not found");
  buf.fill(0xff, at + 4);
  return buf;
}
