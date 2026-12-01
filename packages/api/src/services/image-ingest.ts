import { createHash } from "node:crypto";
import type { SupportedMime } from "@kuv/shared";
import sharp, { type Sharp } from "sharp";
import { detectImageType } from "./filetype";

export interface IngestFile {
  filetype: SupportedMime;
  data: Buffer;
}

export interface IngestResult {
  id: string;
  master: IngestFile;
  original?: IngestFile;
}

// mime → sharp の出力フォーマット
const OUTPUT_FORMAT: Record<SupportedMime, "png" | "jpeg" | "webp" | "gif" | "avif"> = {
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

// pipeline を mime の形式でエンコードする。
// AVIF は effort 2 固定、quality の既定は 80（sharp 既定の quality 50 / effort 4 より劣化が小さく速い）。
// quality は JPEG / WebP / AVIF にだけ効く。指定が無い他の形式は従来どおりオプション無し。
export function encodeAs(
  pipeline: Sharp,
  mime: SupportedMime,
  quality?: number,
): Sharp {
  if (mime === "image/avif") {
    return pipeline.avif({ quality: quality ?? 80, effort: 2 });
  }
  if (quality !== undefined) {
    return pipeline.toFormat(OUTPUT_FORMAT[mime], { quality });
  }
  return pipeline.toFormat(OUTPUT_FORMAT[mime]);
}

export function hashBuffer(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

// 元形式を維持したまま再エンコードし exif/metadata を除去（アニメはフレーム保持）。
// 非対応形式なら null。
// 判定を通っても再エンコードでデコードできない AVIF（10/12-bit、画像データが壊れたもの）も null。
export async function processImage(
  buf: Buffer,
  keepOriginal: boolean,
): Promise<IngestResult | null> {
  const detected = await detectImageType(buf);
  if (!detected) return null;

  // sharp は withMetadata() 未指定時にメタデータを strip する（デフォルト動作）。
  let masterData: Buffer;
  try {
    masterData = await encodeAs(
      sharp(buf, { animated: true }),
      detected.mime,
    ).toBuffer();
  } catch (err) {
    // AVIF だけは、デコードできない入力を非対応として扱う（他の形式は今までどおり例外）。
    if (detected.mime !== "image/avif") throw err;
    console.error("avif の再エンコードに失敗した:", err);
    return null;
  }

  const result: IngestResult = {
    id: hashBuffer(buf),
    master: { filetype: detected.mime, data: masterData },
  };
  if (keepOriginal) {
    result.original = { filetype: detected.mime, data: buf };
  }
  return result;
}
