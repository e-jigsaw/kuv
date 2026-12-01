import { EXT_TO_MIME, isSupportedMime, type ImageVariant } from "@kuv/shared";
import type { Context } from "hono";
import { Hono } from "hono";
import { getDerivative, getImageFile } from "../db/image-queries";
import { derivativeBlobKey, fileKey } from "../services/blob-store";
import { convertImage } from "../services/image-convert";
import { saveDerivative } from "../services/image-store";
import {
  derivativeKey,
  hasTransform,
  parseTransform,
  supportsQuality,
} from "../services/image-transform";
import { createLimiter } from "../util/limit";
import { mutexFallBack } from "../util/mutex-fallback";
import { verifyImageSignature } from "../auth/signed-url";
import { env } from "../env";
import type { AppBindings } from "../types";

export const iRoutes = new Hono<AppBindings>();

interface LoadedFile {
  filetype: string;
  data: Buffer;
}

// id は content-hash なので内容は不変。cookie / API key 認証の応答は長期キャッシュさせる
const CACHE_AUTHED = "private, max-age=31536000, immutable";
// 署名だけで通した応答は共有・再利用させない
const CACHE_SIGNED = "private, no-store";

// master の読み込みと変換は重いので、API 全体で同時 2 件までにする
const limitConversion = createLimiter(2);

function serve(c: Context<AppBindings>, filetype: string, data: Buffer, cacheControl: string) {
  c.header("Content-Type", filetype);
  c.header("Cache-Control", cacheControl);
  // 埋め込み用（設計どおり）
  c.header("Cross-Origin-Resource-Policy", "cross-origin");
  return c.body(new Uint8Array(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength));
}

// DB に行がある前提で object を読む。行があって object が無いのは不整合なので null + ログ
async function loadObject(
  c: Context<AppBindings>,
  id: string,
  variant: ImageVariant,
): Promise<Buffer | null> {
  const key = fileKey(id, variant);
  const data = await c.var.blob.get(key);
  if (!data) console.error(`blob missing for existing row: ${key}`);
  return data;
}

// メタは DB、実バイトは BlobStore から。どちらかが無ければ null
async function loadFile(
  c: Context<AppBindings>,
  id: string,
  variant: ImageVariant,
): Promise<LoadedFile | null> {
  const meta = await getImageFile(c.var.db, id, variant);
  if (!meta) return null;
  const data = await loadObject(c, id, variant);
  return data ? { filetype: meta.filetype, data } : null;
}

// GET /i/:id または /i/:id.:ext（要認証、または署名付き URL）
iRoutes.get("/:idWithExt", async (c) => {
  const idWithExt = c.req.param("idWithExt");
  const dot = idWithExt.indexOf(".");
  const id = dot === -1 ? idWithExt : idWithExt.slice(0, dot);
  const ext = dot === -1 ? null : idWithExt.slice(dot + 1).toLowerCase();
  const variant = c.req.query("variant");
  const transformQuery = {
    w: c.req.query("w"),
    fit: c.req.query("fit"),
    q: c.req.query("q"),
  };
  const transformed = hasTransform(transformQuery);

  // cookie / API key の認証があれば従来どおり。無ければ署名で判定する（user は設定しない）
  let cacheControl = CACHE_AUTHED;
  if (!c.var.user) {
    // 変換パラメータは署名の対象外なので、署名が有効でも通さない
    if (transformed) return c.json({ error: "unauthorized" }, 401);
    const signedVariant =
      variant === undefined ? "master" : variant === "original" ? "original" : null;
    const valid =
      signedVariant !== null &&
      verifyImageSignature(
        {
          id,
          ext: ext ?? "",
          variant: signedVariant,
          exp: c.req.query("exp"),
          sig: c.req.query("sig"),
        },
        env.jwtSecret(),
      );
    if (!valid) return c.json({ error: "unauthorized" }, 401);
    cacheControl = CACHE_SIGNED;
  }

  if (!id) return c.json({ error: "not found" }, 404);

  const targetMime = ext === null ? null : EXT_TO_MIME[ext];
  if (ext !== null && targetMime === undefined) {
    return c.json({ error: "not found" }, 404);
  }

  const transform = parseTransform(transformQuery);
  if (transform === null || (transformed && variant !== undefined)) {
    return c.json({ error: "invalid transform" }, 400);
  }

  // ?variant=original → 保存された元バイト列をそのまま返す。
  // 無ければ 404（master にはフォールバックしない）。ext は同形式のみ許可し、変換はしない。
  if (variant !== undefined) {
    if (variant !== "original") return c.json({ error: "invalid variant" }, 400);
    const original = await loadFile(c, id, "original");
    if (!original) return c.json({ error: "not found" }, 404);
    if (targetMime && targetMime !== original.filetype) {
      return c.json({ error: "not found" }, 404);
    }
    return serve(c, original.filetype, original.data, cacheControl);
  }

  // ここではメタだけ見る。master の実バイトは必要になるまで読まない
  const meta = await getImageFile(c.var.db, id, "master");
  if (!meta) return c.json({ error: "not found" }, 404);

  // 変換パラメータも無く、ext 無し、または master と同形式 → master をそのまま返す
  if (!transformed && (!targetMime || targetMime === meta.filetype)) {
    const data = await loadObject(c, id, "master");
    if (!data) return c.json({ error: "not found" }, 404);
    return serve(c, meta.filetype, data, cacheControl);
  }

  if (transformed && !isSupportedMime(meta.filetype)) {
    return c.json({ error: "unsupported image type" }, 400);
  }
  // ext 無しでここに来るのは変換パラメータがある時だけ（master の形式は確認済み）
  const outputMime = targetMime ?? meta.filetype;
  if (!isSupportedMime(outputMime) || (transform.q !== undefined && !supportsQuality(outputMime))) {
    return c.json({ error: "invalid transform" }, 400);
  }

  // derivative キャッシュ。miss（DB 行 or object が無い）は mutex 内で変換して保存
  const key = derivativeKey(outputMime, transform);
  const derivative = await mutexFallBack<LoadedFile | null>(
    `${id}:${key}`,
    async () => {
      const cached = await getDerivative(c.var.db, id, key);
      if (!cached) return null;
      const data = await c.var.blob.get(derivativeBlobKey(id, key));
      return data ? { filetype: cached.filetype, data } : null;
    },
    async () => {
      const data = await limitConversion(async () => {
        // 枠を待つ間に削除されることがあるので、行から読み直す
        const master = await loadFile(c, id, "master");
        return master && convertImage(master.data, outputMime, transform);
      });
      if (!data) return null;
      // 保存は枠を空けてから。変換中に削除されていたら保存されない
      const file = { filetype: outputMime, data };
      return (await saveDerivative(c.var.db, c.var.blob, id, key, file)) ? file : null;
    },
  );
  if (!derivative) return c.json({ error: "not found" }, 404);
  return serve(c, derivative.filetype, derivative.data, cacheControl);
});
