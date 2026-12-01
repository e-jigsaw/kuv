import type { SupportedMime } from "@kuv/shared";
import sharp from "sharp";
import { encodeAs } from "./image-ingest";
import type { ImageTransform } from "./image-transform";

// master buffer を対象形式に変換する。
// 指定が無ければ形式変換のみ。アニメ対応形式（webp/gif）へは {animated:true} でフレーム保持、png/jpeg/avif へは 1 フレーム目に潰れる。
// 指定（w / fit / q）が 1 つでもあれば、出力形式を問わず 1 フレーム目の静止画にし、EXIF の向きを反映する。拡大はしない。
export async function convertImage(
  buf: Buffer,
  targetMime: SupportedMime,
  transform?: ImageTransform,
): Promise<Buffer> {
  const { w, fit, q } = transform ?? {};
  const transformed = w !== undefined || fit !== undefined || q !== undefined;
  const animatedOut =
    targetMime === "image/webp" || targetMime === "image/gif";
  let pipeline = sharp(buf, { animated: animatedOut && !transformed });
  // 移行した master には EXIF の向きが残っていることがある。出力ではタグが消えるので、先に画素へ反映する
  if (transformed) pipeline = pipeline.autoOrient();
  if (w !== undefined) {
    if (fit === "square") {
      // cover + withoutEnlargement は片辺が足りないと正方形にならないので、一辺を自分で決める
      const { width, height } = await pipeline.metadata();
      const side = Math.min(w, width, height);
      pipeline = pipeline.resize({
        width: side,
        height: side,
        fit: "cover",
        position: "centre",
      });
    } else {
      pipeline = pipeline.resize({ width: w, withoutEnlargement: true });
    }
  }
  // jpeg はアルファ非対応。sharp デフォルトの黒合成ではなく白背景に flatten する
  if (targetMime === "image/jpeg") {
    pipeline = pipeline.flatten({ background: { r: 255, g: 255, b: 255 } });
  }
  return encodeAs(pipeline, targetMime, q).toBuffer();
}
