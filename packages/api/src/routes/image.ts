import { MIME_TO_EXT, PAGE_SIZE, type SupportedMime } from "@kuv/shared";
import { Hono } from "hono";
import { SIGNED_URL_TTL_SECONDS, signImageUrl } from "../auth/signed-url";
import { env } from "../env";
import { requireAuth } from "../middleware/auth";
import {
  findImageById,
  findImageForUser,
  getImageFile,
  getSettings,
  listImages,
} from "../db/image-queries";
import { hashBuffer, processImage } from "../services/image-ingest";
import { removeImage, saveImage, vacuumDerivatives } from "../services/image-store";
import type { AppBindings } from "../types";

export const imageRoutes = new Hono<AppBindings>();

function links(id: string, mime: string) {
  const ext = MIME_TO_EXT[mime as SupportedMime] ?? "bin";
  return { view: `/i/${id}`, direct: `/i/${id}.${ext}` };
}

// 自分の画像一覧（要認証）。created desc・ページ番号 + オフセット。
// page は 1 始まり、不正値・未指定は 1 に丸める。
imageRoutes.get("/list", requireAuth, async (c) => {
  const parsed = Number.parseInt(c.req.query("page") ?? "", 10);
  const page = Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
  const offset = (page - 1) * PAGE_SIZE;
  const { rows, total } = await listImages(c.var.db, c.var.user!.id, {
    limit: PAGE_SIZE,
    offset,
  });
  return c.json({
    images: rows.map((r) => ({
      id: r.id,
      file_name: r.fileName,
      created: r.created,
      master_filetype: r.masterFiletype,
      links: links(r.id, r.masterFiletype),
    })),
    total,
    page,
    pageSize: PAGE_SIZE,
  });
});

// 個別画像メタ（要認証・所有者一致）。SSR の +data 用。
// 注: GET "/list" より後に登録すること（"/list" を ":id" にマッチさせないため）
imageRoutes.get("/:id", requireAuth, async (c) => {
  const id = c.req.param("id");
  const row = await findImageForUser(c.var.db, id, c.var.user!.id);
  if (!row) return c.json({ error: "not found" }, 404);
  return c.json({
    id: row.id,
    file_name: row.fileName,
    created: row.created,
    master_filetype: row.masterFiletype,
    links: links(row.id, row.masterFiletype),
  });
});

// 署名付き URL の発行（要認証）。所有者は見ない（GET /i/:id の読み取り権限に揃える）。
// original があればそれ、無ければ master を指す。
imageRoutes.post("/:id/signed-url", requireAuth, async (c) => {
  const id = c.req.param("id");
  const original = await getImageFile(c.var.db, id, "original");
  const file = original ?? (await getImageFile(c.var.db, id, "master"));
  if (!file) return c.json({ error: "not found" }, 404);
  const variant = original ? "original" : "master";
  // 拡張子の対応が無い形式（qoi など）は拡張子無しの URL に署名する（配信側は ext "" で検証する）
  const ext: string = MIME_TO_EXT[file.filetype as SupportedMime] ?? "";
  const exp = Math.floor(Date.now() / 1000) + SIGNED_URL_TTL_SECONDS;
  const sig = signImageUrl({ id, ext, variant, exp }, env.jwtSecret());
  const variantQuery = variant === "original" ? "variant=original&" : "";
  return c.json({
    url: `/i/${id}${ext ? `.${ext}` : ""}?${variantQuery}exp=${exp}&sig=${sig}`,
    expires_at: new Date(exp * 1000).toISOString(),
    variant,
    filetype: file.filetype,
  });
});

// アップロード（要認証）。multipart の "file" フィールドを受け取る。
// 自家用・単一ユーザー前提のため bodyLimit は意図的に未設定
imageRoutes.post("/", requireAuth, async (c) => {
  const body = await c.req.parseBody();
  const file = body["file"];
  if (!(file instanceof File)) {
    return c.json({ error: "no file" }, 400);
  }
  const buf = Buffer.from(await file.arrayBuffer());

  // dedupe: 既存 id なら再処理せず既存を返す。
  // 注: owner は見ない（単一 admin 前提。マルチユーザー化するなら要 owner チェック）
  const id = hashBuffer(buf);
  const existing = await findImageById(c.var.db, id);
  if (existing) {
    return c.json({
      id: existing.id,
      file_name: existing.fileName,
      links: links(id, existing.masterFiletype),
    });
  }

  const user = c.var.user!;
  const settings = await getSettings(c.var.db);
  const result = await processImage(buf, settings.keepOriginal);
  if (!result) {
    return c.json({ error: "unsupported file type" }, 415);
  }

  const fileName = file.name || "image";
  await saveImage(
    c.var.db,
    c.var.blob,
    { id: result.id, userId: user.id, fileName },
    result.master,
    result.original,
  );

  return c.json({
    id: result.id,
    file_name: fileName,
    links: links(result.id, result.master.filetype),
  });
});

// 使われていない derivative の削除（要認証）。所有者は見ず、全画像が対象。
// 保持期間は API 側の定数で決め、query と body は読まない。
imageRoutes.post("/derivatives/vacuum", requireAuth, async (c) => {
  const result = await vacuumDerivatives(c.var.db, c.var.blob);
  // 初回は長引きうる。クライアントが切れても API は走り続けるので、完了と件数をログに残す
  console.log(`derivative vacuum finished: deleted=${result.deleted} failed=${result.failed}`);
  return c.json(result);
});

// 削除（要認証）。所有者一致のみ。
// c.var.user.id は DB 由来の UUID（removeImage は非 UUID を渡すと pg エラーを投げる契約）
imageRoutes.delete("/:id", requireAuth, async (c) => {
  const id = c.req.param("id");
  const ok = await removeImage(c.var.db, c.var.blob, id, c.var.user!.id);
  if (!ok) return c.json({ error: "not found" }, 404);
  return c.json({ ok: true });
});
