import { settings } from "@kuv/shared";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { seedAdmin, startTestDb, type TestDb } from "../test/db";
import {
  deleteImage,
  deleteStaleDerivative,
  findImageById,
  getDerivative,
  getImageFile,
  getSettings,
  insertDerivative,
  insertImage,
  listImageBlobKeys,
  listImages,
  listStaleDerivatives,
  updateSettings,
} from "./image-queries";

let t: TestDb;
let adminId: string;

beforeAll(async () => {
  t = await startTestDb();
  adminId = await seedAdmin(t.db, "admin", "hash");
});

afterAll(async () => {
  await t.teardown();
});

const master = { filetype: "image/png" } as const;

test("findImageById returns null when absent", async () => {
  expect(await findImageById(t.db, "missing")).toBe(null);
});

test("insertImage then findImageById round-trips metadata", async () => {
  await insertImage(
    t.db,
    { id: "img-a", userId: adminId, fileName: "a.png" },
    master,
  );
  const row = await findImageById(t.db, "img-a");
  expect(row).toEqual({
    id: "img-a",
    userId: adminId,
    fileName: "a.png",
    masterFiletype: "image/png",
  });
});

test("insertImage with original stores both image_file rows", async () => {
  await insertImage(
    t.db,
    { id: "img-b", userId: adminId, fileName: "b.png" },
    master,
    { filetype: "image/png" },
  );
  const { rows } = await t.pool.query(
    "select variant from image_file where image_id = $1 order by variant",
    ["img-b"],
  );
  expect(rows.map((r) => r.variant)).toEqual(["master", "original"]);
});

test("getSettings defaults keepOriginal to false when no row", async () => {
  expect(await getSettings(t.db)).toEqual({ keepOriginal: false });
});

test("getSettings reads keep_original from the settings row", async () => {
  await t.db.insert(settings).values({ id: 1, keepOriginal: true });
  expect(await getSettings(t.db)).toEqual({ keepOriginal: true });
  await t.db.delete(settings);
});

test("deleteImage removes only the owner's image and cascades files", async () => {
  await insertImage(
    t.db,
    { id: "img-c", userId: adminId, fileName: "c.png" },
    master,
  );
  // 別ユーザー id では消えない
  expect(await deleteImage(t.db, "img-c", "00000000-0000-0000-0000-000000000000")).toBe(false);
  // 所有者なら消える
  expect(await deleteImage(t.db, "img-c", adminId)).toBe(true);
  expect(await findImageById(t.db, "img-c")).toBe(null);
  const { rows } = await t.pool.query(
    "select count(*)::int as n from image_file where image_id = $1",
    ["img-c"],
  );
  expect(rows[0].n).toBe(0);
});

test("getImageFile returns the master filetype", async () => {
  await insertImage(
    t.db,
    { id: "img-f", userId: adminId, fileName: "f.png" },
    { filetype: "image/png" },
  );
  expect(await getImageFile(t.db, "img-f", "master")).toEqual({ filetype: "image/png" });
});

test("getImageFile returns null for a missing variant", async () => {
  expect(await getImageFile(t.db, "img-f", "original")).toBe(null);
});

test("insertDerivative then getDerivative round-trips and bumps last_read", async () => {
  await insertDerivative(t.db, "img-f", "key-1", "image/webp");

  const before = await t.pool.query(
    "select last_read from image_derivative where image_id = $1 and key = $2",
    ["img-f", "key-1"],
  );

  // last_read の差が出るよう少し待つ
  await new Promise((r) => setTimeout(r, 20));

  const d = await getDerivative(t.db, "img-f", "key-1");
  expect(d).toEqual({ filetype: "image/webp" });

  const after = await t.pool.query(
    "select last_read from image_derivative where image_id = $1 and key = $2",
    ["img-f", "key-1"],
  );
  expect(new Date(after.rows[0].last_read).getTime()).toBeGreaterThan(
    new Date(before.rows[0].last_read).getTime(),
  );
});

test("getDerivative returns null on miss", async () => {
  expect(await getDerivative(t.db, "img-f", "no-such-key")).toBe(null);
});

test("insertDerivative ignores a duplicate (image_id, key)", async () => {
  await insertDerivative(t.db, "img-f", "key-1", "image/png");
  const { rows } = await t.pool.query(
    "select count(*)::int as n from image_derivative where image_id = $1 and key = $2",
    ["img-f", "key-1"],
  );
  expect(rows[0].n).toBe(1);
  // 先勝ち: filetype は最初の image/webp のまま
  expect(await getDerivative(t.db, "img-f", "key-1")).toEqual({ filetype: "image/webp" });
});

test("listImages paginates newest first and returns total", async () => {
  // 専用ユーザーで 3 枚（created の差を作る）
  const uid = await seedAdmin(t.db, "pager", "hash");
  for (const n of ["p1", "p2", "p3"]) {
    await insertImage(
      t.db,
      { id: n, userId: uid, fileName: `${n}.png` },
      { filetype: "image/png" },
    );
    await new Promise((r) => setTimeout(r, 10));
  }

  const page1 = await listImages(t.db, uid, { limit: 2, offset: 0 });
  expect(page1.total).toBe(3);
  expect(page1.rows.map((r) => r.id)).toEqual(["p3", "p2"]);
  expect(page1.rows[0]).toMatchObject({ fileName: "p3.png", masterFiletype: "image/png" });
  expect(page1.rows[0]!.created).toBeInstanceOf(Date);

  const page2 = await listImages(t.db, uid, { limit: 2, offset: 2 });
  expect(page2.total).toBe(3);
  expect(page2.rows.map((r) => r.id)).toEqual(["p1"]);
});

test("listImages returns empty rows with correct total past the end", async () => {
  const uid = await seedAdmin(t.db, "pager2", "hash");
  await insertImage(
    t.db,
    { id: "q1", userId: uid, fileName: "q1.png" },
    { filetype: "image/png" },
  );
  const beyond = await listImages(t.db, uid, { limit: 24, offset: 24 });
  expect(beyond.rows).toEqual([]);
  expect(beyond.total).toBe(1);
});

test("listImages returns empty rows and total 0 for a user with no images", async () => {
  const res = await listImages(t.db, "00000000-0000-0000-0000-000000000000", {
    limit: 24,
    offset: 0,
  });
  expect(res.rows).toEqual([]);
  expect(res.total).toBe(0);
});

test("updateSettings upserts the single settings row", async () => {
  // 行が無い状態から PUT 相当
  await updateSettings(t.db, { keepOriginal: true });
  expect(await getSettings(t.db)).toEqual({ keepOriginal: true });
  // 再度 upsert（冪等）
  await updateSettings(t.db, { keepOriginal: false });
  expect(await getSettings(t.db)).toEqual({ keepOriginal: false });
  // 後始末（他テストへの影響防止）
  await t.db.delete(settings);
});

test("listImageBlobKeys returns variant and derivative keys", async () => {
  await insertImage(
    t.db,
    { id: "img-k", userId: adminId, fileName: "k.png" },
    { filetype: "image/png" },
    { filetype: "image/png" },
  );
  await insertDerivative(t.db, "img-k", "dk", "image/webp");
  expect((await listImageBlobKeys(t.db, "img-k")).sort()).toEqual(
    ["img-k/d/dk", "img-k/master", "img-k/original"].sort(),
  );
});

test("listImageBlobKeys returns an empty list for an unknown image", async () => {
  expect(await listImageBlobKeys(t.db, "no-such-image")).toEqual([]);
});

// 基準時刻を過去にして、他のテストが残した行（last_read は実際の現在時刻）を対象から外す
const CUTOFF = new Date("2026-01-01T00:00:00.000Z");

async function insertDerivativeReadAt(imageId: string, key: string, offsetMs: number): Promise<string> {
  await insertDerivative(t.db, imageId, key, "image/webp");
  const { rows } = await t.pool.query<{ id: string }>(
    "update image_derivative set last_read = $3 where image_id = $1 and key = $2 returning id",
    [imageId, key, new Date(CUTOFF.getTime() + offsetMs)],
  );
  return rows[0]!.id;
}

async function derivativeKeys(imageId: string): Promise<string[]> {
  const { rows } = await t.pool.query<{ key: string }>(
    "select key from image_derivative where image_id = $1 order by key",
    [imageId],
  );
  return rows.map((r) => r.key);
}

describe("stale derivatives", () => {
  const imageId = "img-stale";

  beforeEach(async () => {
    await insertImage(t.db, { id: imageId, userId: adminId, fileName: "s.png" }, master);
  });

  afterEach(async () => {
    await deleteImage(t.db, imageId, adminId);
  });

  test("listStaleDerivatives returns only rows read before the cutoff", async () => {
    const id = await insertDerivativeReadAt(imageId, "before", -1);
    await insertDerivativeReadAt(imageId, "exact", 0);
    await insertDerivativeReadAt(imageId, "after", 1);

    expect(await listStaleDerivatives(t.db, CUTOFF)).toEqual([{ id, imageId, key: "before" }]);
  });

  test("deleteStaleDerivative deletes only a row read before the cutoff", async () => {
    const before = await insertDerivativeReadAt(imageId, "before", -1);
    const other = await insertDerivativeReadAt(imageId, "other", -1);
    const exact = await insertDerivativeReadAt(imageId, "exact", 0);

    expect(await deleteStaleDerivative(t.db, before, CUTOFF)).toBe(true);
    expect(await deleteStaleDerivative(t.db, before, CUTOFF)).toBe(false);
    expect(await deleteStaleDerivative(t.db, exact, CUTOFF)).toBe(false);
    // 同じく期限切れでも、指定していない行は消さない
    expect(await derivativeKeys(imageId)).toEqual(["exact", "other"]);
    expect(await deleteStaleDerivative(t.db, other, CUTOFF)).toBe(true);
  });

  test("deleteStaleDerivative keeps a row used after listing", async () => {
    await insertDerivativeReadAt(imageId, "used", -1);
    const [row] = await listStaleDerivatives(t.db, CUTOFF);
    expect(row).toMatchObject({ imageId, key: "used" });

    expect(await getDerivative(t.db, imageId, "used")).toEqual({ filetype: "image/webp" });
    expect(await deleteStaleDerivative(t.db, row!.id, CUTOFF)).toBe(false);
    expect(await derivativeKeys(imageId)).toEqual(["used"]);
  });
});
