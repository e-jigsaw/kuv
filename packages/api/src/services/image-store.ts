import type { Db } from "../db";
import {
  deleteImage,
  deleteStaleDerivative,
  findImageById,
  insertDerivative,
  insertImage,
  listImageBlobKeys,
  listStaleDerivatives,
  type ImageMeta,
} from "../db/image-queries";
import { withKeyLock } from "../util/key-lock";
import { derivativeBlobKey, fileKey, type BlobStore } from "./blob-store";
import type { IngestFile } from "./image-ingest";

// アップロードの保存。順序は「S3 put → DB insert」。
// ズレた時の壊れ方を「S3 にだけある（孤児）」側に寄せ、「DB にあるのに実体が無い」は作らない。
export async function saveImage(
  db: Db,
  blob: BlobStore,
  meta: Omit<ImageMeta, "masterFiletype">,
  master: IngestFile,
  original?: IngestFile,
): Promise<void> {
  return withKeyLock(`image:${meta.id}`, () => saveImageLocked(db, blob, meta, master, original));
}

async function saveImageLocked(
  db: Db,
  blob: BlobStore,
  meta: Omit<ImageMeta, "masterFiletype">,
  master: IngestFile,
  original?: IngestFile,
): Promise<void> {
  // 同じ id（= 同じバイト）の行が既にあれば何もしない。
  // route 側の dedupe チェックはロックの外なので、ここ（ロック内）で確認し直す。
  if ((await findImageById(db, meta.id)) !== null) return;
  const putKeys: string[] = [];
  try {
    await blob.put(fileKey(meta.id, "master"), master.data, master.filetype);
    putKeys.push(fileKey(meta.id, "master"));
    if (original) {
      await blob.put(fileKey(meta.id, "original"), original.data, original.filetype);
      putKeys.push(fileKey(meta.id, "original"));
    }
    await insertImage(db, meta, master, original);
  } catch (err) {
    // key は内容由来（id = content hash）なので、同じバイトの並行アップロードが
    // 先に commit していたら、その object を消すと「DB にあるのに実体が無い」になる。
    // 行が存在する（または確認に失敗した）時は片付けをスキップして元のエラーを投げ直す。
    let skipCleanup = false;
    try {
      skipCleanup = (await findImageById(db, meta.id)) !== null;
    } catch (e) {
      skipCleanup = true;
      console.error(`failed to check row before blob cleanup for ${meta.id}`, e);
    }
    if (!skipCleanup) {
      // put 済みの object を best-effort で片付けてから元のエラーを投げ直す
      await blob.delete(putKeys).catch((e) => {
        console.error(`failed to clean up blobs for ${meta.id}`, e);
      });
    }
    throw err;
  }
}

// derivative の保存。順序は saveImage と同じく「S3 put → DB insert」。
// 元画像が無ければ（変換中に削除された場合など）何も保存せず false。S3 / DB の失敗は例外のまま返す。
export async function saveDerivative(
  db: Db,
  blob: BlobStore,
  imageId: string,
  key: string,
  file: IngestFile,
): Promise<boolean> {
  // 同じ id の並行 removeImage と直列化する（確認した後に削除されて object が残るのを防ぐため）
  return withKeyLock(`image:${imageId}`, async () => {
    if ((await findImageById(db, imageId)) === null) return false;
    await blob.put(derivativeBlobKey(imageId, key), file.data, file.filetype);
    await insertDerivative(db, imageId, key, file.filetype);
    return true;
  });
}

// 削除。順序は「DB delete（cascade）→ S3 best-effort delete」。
// S3 側の失敗はログだけ残して成功扱い（孤児は許容。sweep は後日）。
export async function removeImage(
  db: Db,
  blob: BlobStore,
  id: string,
  userId: string,
): Promise<boolean> {
  // 同じ id の並行 saveImage と直列化する（delete 直後の再アップロードの object を消さないため）
  return withKeyLock(`image:${id}`, () => removeImageLocked(db, blob, id, userId));
}

async function removeImageLocked(
  db: Db,
  blob: BlobStore,
  id: string,
  userId: string,
): Promise<boolean> {
  const keys = await listImageBlobKeys(db, id);
  const ok = await deleteImage(db, id, userId);
  if (!ok) return false;
  await blob.delete(keys).catch((e) => {
    console.error(`failed to delete blobs for ${id}`, e);
  });
  return true;
}

// 最後の利用（last_read）からこの時間より長くたった derivative を vacuum で消す
export const DERIVATIVE_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

// 使われていない derivative の削除。順序は removeImage と同じく「DB delete → S3 delete」。
// deleted は DB から消した件数、failed はそのうち S3 の削除に失敗した件数（孤児は許容）。
// DB の失敗は例外のまま返す。
export async function vacuumDerivatives(
  db: Db,
  blob: BlobStore,
  now: Date = new Date(),
): Promise<{ deleted: number; failed: number }> {
  const cutoff = new Date(now.getTime() - DERIVATIVE_RETENTION_MS);
  let deleted = 0;
  let failed = 0;
  for (const { id, imageId, key } of await listStaleDerivatives(db, cutoff)) {
    // 同じ画像の並行 saveDerivative / removeImage と直列化する
    // （S3 の削除が終わる前に同じ key で保存されると、新しい object を消してしまうため）
    await withKeyLock(`image:${imageId}`, async () => {
      // 一覧を取った後に使われた行や、もう無い行は何もしない
      if (!(await deleteStaleDerivative(db, id, cutoff))) return;
      deleted++;
      const objectKey = derivativeBlobKey(imageId, key);
      try {
        await blob.delete([objectKey]);
      } catch (e) {
        failed++;
        console.error(`failed to delete derivative blob ${objectKey}`, e);
      }
    });
  }
  return { deleted, failed };
}
