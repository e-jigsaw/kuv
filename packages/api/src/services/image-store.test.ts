import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { seedAdmin, startTestDb, type TestDb } from "../test/db";
import { insertDerivative } from "../db/image-queries";
import { createMemoryBlobStore, type BlobStore } from "./blob-store";
import { removeImage, saveDerivative, saveImage } from "./image-store";

let t: TestDb;
let adminId: string;

beforeAll(async () => {
  t = await startTestDb();
  adminId = await seedAdmin(t.db, "admin", "hash");
});

afterAll(async () => {
  await t.teardown();
});

const png = (b: number[]) => ({ filetype: "image/png" as const, data: Buffer.from(b) });

test("saveImage puts master and original then inserts rows", async () => {
  const blob = createMemoryBlobStore();
  await saveImage(t.db, blob, { id: "s1", userId: adminId, fileName: "s1.png" }, png([1]), png([2, 2]));
  expect(await blob.head("s1/master")).toEqual({ size: 1 });
  expect(await blob.head("s1/original")).toEqual({ size: 2 });
  const { rows } = await t.pool.query(
    "select count(*)::int as n from image_file where image_id = $1",
    ["s1"],
  );
  expect(rows[0].n).toBe(2);
});

test("saveImage removes put objects when the DB insert fails", async () => {
  const blob = createMemoryBlobStore();
  // 存在しない user_id で FK 違反を起こす
  await expect(
    saveImage(
      t.db,
      blob,
      { id: "s2", userId: "00000000-0000-0000-0000-000000000000", fileName: "s2.png" },
      png([1]),
      png([2]),
    ),
  ).rejects.toThrow();
  expect(await blob.head("s2/master")).toBe(null);
  expect(await blob.head("s2/original")).toBe(null);
});

test("saveImage returns without touching objects when a row for the same id already exists", async () => {
  const blob = createMemoryBlobStore();
  const meta = { id: "s4", userId: adminId, fileName: "s4.png" };
  await saveImage(t.db, blob, meta, png([1]), png([2]));
  // 同じ id の再保存は no-op。先行 upload の object は触らない
  await expect(saveImage(t.db, blob, meta, png([1]), png([2]))).resolves.toBeUndefined();
  expect(await blob.head("s4/master")).toEqual({ size: 1 });
  expect(await blob.head("s4/original")).toEqual({ size: 1 });
  const { rows } = await t.pool.query("select count(*)::int as n from image where id = $1", ["s4"]);
  expect(rows[0].n).toBe(1);
});

test("concurrent removeImage and saveImage of the same id end consistent", async () => {
  for (const order of ["remove-first", "save-first"] as const) {
    const id = `c-${order}`;
    const blob = createMemoryBlobStore();
    const meta = { id, userId: adminId, fileName: `${id}.png` };
    await saveImage(t.db, blob, meta, png([1]), png([2]));
    const ops =
      order === "remove-first"
        ? [removeImage(t.db, blob, id, adminId), saveImage(t.db, blob, meta, png([1]), png([2]))]
        : [saveImage(t.db, blob, meta, png([1]), png([2])), removeImage(t.db, blob, id, adminId)];
    await Promise.all(ops);
    const { rows } = await t.pool.query("select count(*)::int as n from image where id = $1", [id]);
    if (rows[0].n > 0) {
      expect(await blob.head(`${id}/master`)).toEqual({ size: 1 });
    }
  }
});

test("saveImage leaves no row when blob.put fails", async () => {
  const failing: BlobStore = {
    ...createMemoryBlobStore(),
    put: async () => {
      throw new Error("s3 down");
    },
  };
  await expect(
    saveImage(t.db, failing, { id: "s3", userId: adminId, fileName: "s3.png" }, png([1])),
  ).rejects.toThrow("s3 down");
  const { rows } = await t.pool.query("select count(*)::int as n from image where id = $1", ["s3"]);
  expect(rows[0].n).toBe(0);
});

test("removeImage deletes rows and all objects including derivatives", async () => {
  const blob = createMemoryBlobStore();
  await saveImage(t.db, blob, { id: "r1", userId: adminId, fileName: "r1.png" }, png([1]), png([2]));
  await insertDerivative(t.db, "r1", "dk", "image/webp");
  await blob.put("r1/d/dk", Buffer.from([3]), "image/webp");

  expect(await removeImage(t.db, blob, "r1", adminId)).toBe(true);
  expect(await blob.head("r1/master")).toBe(null);
  expect(await blob.head("r1/original")).toBe(null);
  expect(await blob.head("r1/d/dk")).toBe(null);
});

test("removeImage returns false and touches no objects for another owner", async () => {
  const blob = createMemoryBlobStore();
  await saveImage(t.db, blob, { id: "r2", userId: adminId, fileName: "r2.png" }, png([1]));
  expect(await removeImage(t.db, blob, "r2", "00000000-0000-0000-0000-000000000000")).toBe(false);
  expect(await blob.head("r2/master")).toEqual({ size: 1 });
});

test("removeImage still succeeds when blob.delete fails", async () => {
  const base = createMemoryBlobStore();
  await saveImage(t.db, base, { id: "r3", userId: adminId, fileName: "r3.png" }, png([1]));
  const failing: BlobStore = {
    ...base,
    delete: async () => {
      throw new Error("s3 down");
    },
  };
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await removeImage(t.db, failing, "r3", adminId)).toBe(true);
  expect(spy).toHaveBeenCalled();
  spy.mockRestore();
  const { rows } = await t.pool.query("select count(*)::int as n from image where id = $1", ["r3"]);
  expect(rows[0].n).toBe(0);
});

const webp = (b: number[]) => ({ filetype: "image/webp" as const, data: Buffer.from(b) });

async function derivativeCount(id: string): Promise<number> {
  const { rows } = await t.pool.query(
    "select count(*)::int as n from image_derivative where image_id = $1",
    [id],
  );
  return rows[0].n;
}

test("saveDerivative stores the object and row, and removeImage deletes both", async () => {
  const blob = createMemoryBlobStore();
  await saveImage(t.db, blob, { id: "d1", userId: adminId, fileName: "d1.png" }, png([1]));

  expect(await saveDerivative(t.db, blob, "d1", "dk", webp([3, 4]))).toBe(true);
  expect(await blob.head("d1/d/dk")).toEqual({ size: 2 });
  const { rows } = await t.pool.query(
    "select key, filetype from image_derivative where image_id = $1",
    ["d1"],
  );
  expect(rows).toEqual([{ key: "dk", filetype: "image/webp" }]);

  expect(await removeImage(t.db, blob, "d1", adminId)).toBe(true);
  expect(await blob.head("d1/d/dk")).toBe(null);
  expect(await derivativeCount("d1")).toBe(0);
});

test("saveDerivative returns false without putting when the image does not exist", async () => {
  const blob = createMemoryBlobStore();
  const put = vi.spyOn(blob, "put");
  try {
    expect(await saveDerivative(t.db, blob, "d2", "dk", webp([3]))).toBe(false);
    expect(put).not.toHaveBeenCalled();
  } finally {
    put.mockRestore();
  }
});

test("removeImage waits for a running saveDerivative and leaves nothing behind", async () => {
  const blob = createMemoryBlobStore();
  await saveImage(t.db, blob, { id: "d3", userId: adminId, fileName: "d3.png" }, png([1]));

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const realPut = blob.put;
  const put = vi.spyOn(blob, "put").mockImplementation(async (...args) => {
    await gate;
    return realPut(...args);
  });
  const ops: Promise<boolean>[] = [];
  try {
    ops.push(saveDerivative(t.db, blob, "d3", "dk", webp([3])));
    ops.push(removeImage(t.db, blob, "d3", adminId));
    await vi.waitFor(() => expect(put).toHaveBeenCalledTimes(1));
    release();
    expect(await Promise.all(ops)).toEqual([true, true]);
    expect(await blob.head("d3/d/dk")).toBe(null);
    expect(await derivativeCount("d3")).toBe(0);
  } finally {
    release();
    await Promise.allSettled(ops);
    put.mockRestore();
  }
});
