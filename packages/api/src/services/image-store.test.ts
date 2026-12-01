import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { seedAdmin, startTestDb, type TestDb } from "../test/db";
import {
  deleteStaleDerivative,
  getDerivative,
  insertDerivative,
  listStaleDerivatives,
} from "../db/image-queries";
import { createMemoryBlobStore, type BlobStore } from "./blob-store";
import type { IngestFile } from "./image-ingest";
import {
  DERIVATIVE_RETENTION_MS,
  removeImage,
  saveDerivative,
  saveImage,
  vacuumDerivatives,
} from "./image-store";

// vacuum のテストで止めたり失敗させたりするための差し替え。普段の動きは本物のまま
vi.mock("../db/image-queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/image-queries")>();
  return {
    ...actual,
    listStaleDerivatives: vi.fn(actual.listStaleDerivatives),
    deleteStaleDerivative: vi.fn(actual.deleteStaleDerivative),
  };
});

const { listStaleDerivatives: realList } = await vi.importActual<
  typeof import("../db/image-queries")
>("../db/image-queries");

const listMock = vi.mocked(listStaleDerivatives);
const deleteRowMock = vi.mocked(deleteStaleDerivative);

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

describe("vacuumDerivatives", () => {
  const NOW = new Date("2026-01-15T00:00:00.000Z");
  const CUTOFF = new Date("2026-01-01T00:00:00.000Z");
  const STALE = new Date(CUTOFF.getTime() - 1);

  let blob: BlobStore;

  // vacuum は DB 全体が対象なので、他のテストが残した行も、このテストの行も毎回消す
  async function clearImages() {
    await t.pool.query("delete from image");
  }

  beforeEach(async () => {
    await clearImages();
    blob = createMemoryBlobStore();
  });

  afterEach(async () => {
    await clearImages();
  });

  async function addImage(id: string) {
    const meta = { id, userId: adminId, fileName: `${id}.png` };
    await saveImage(t.db, blob, meta, png([1]), png([2, 2]));
  }

  async function addDerivative(
    id: string,
    key: string,
    lastRead: Date,
    file: IngestFile = webp([3]),
  ) {
    expect(await saveDerivative(t.db, blob, id, key, file)).toBe(true);
    await t.pool.query(
      "update image_derivative set last_read = $3 where image_id = $1 and key = $2",
      [id, key, lastRead],
    );
  }

  async function derivativeRows(id: string): Promise<Array<{ id: string; key: string }>> {
    const { rows } = await t.pool.query<{ id: string; key: string }>(
      "select id, key from image_derivative where image_id = $1 order by key",
      [id],
    );
    return rows;
  }

  async function imageCount(id: string): Promise<number> {
    const { rows } = await t.pool.query("select count(*)::int as n from image where id = $1", [id]);
    return rows[0].n;
  }

  function createGate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { opened, open };
  }

  // blob.delete を gate が開くまで止める
  function holdBlobDelete() {
    const gate = createGate();
    const realDelete = blob.delete;
    const spy = vi.spyOn(blob, "delete").mockImplementation(async (keys) => {
      await gate.opened;
      return realDelete(keys);
    });
    return { ...gate, spy };
  }

  test("deletes only derivatives unused for more than 14 days", async () => {
    expect(DERIVATIVE_RETENTION_MS).toBe(NOW.getTime() - CUTOFF.getTime());
    await addImage("v1");
    await addImage("v2");
    await addDerivative("v1", "webp", STALE);
    await addDerivative("v2", "png", STALE, png([4]));
    await addDerivative("v1", "exact", CUTOFF);

    expect(await vacuumDerivatives(t.db, blob, NOW)).toEqual({ deleted: 2, failed: 0 });

    expect((await derivativeRows("v1")).map((r) => r.key)).toEqual(["exact"]);
    expect(await derivativeRows("v2")).toEqual([]);
    expect(await blob.head("v1/d/webp")).toBe(null);
    expect(await blob.head("v2/d/png")).toBe(null);
    expect(await blob.head("v1/d/exact")).toEqual({ size: 1 });
    for (const id of ["v1", "v2"]) {
      const { rows } = await t.pool.query(
        "select variant from image_file where image_id = $1 order by variant",
        [id],
      );
      expect(rows).toEqual([{ variant: "master" }, { variant: "original" }]);
      expect(await blob.head(`${id}/master`)).toEqual({ size: 1 });
      expect(await blob.head(`${id}/original`)).toEqual({ size: 2 });
    }
  });

  test("does nothing when no derivative is stale", async () => {
    await addImage("v1");
    await addDerivative("v1", "exact", CUTOFF);
    const deleteSpy = vi.spyOn(blob, "delete");
    try {
      expect(await vacuumDerivatives(t.db, blob, NOW)).toEqual({ deleted: 0, failed: 0 });
      expect(deleteSpy).not.toHaveBeenCalled();
    } finally {
      deleteSpy.mockRestore();
    }
  });

  test("logs and counts a failed blob.delete, then continues", async () => {
    await addImage("v1");
    await addDerivative("v1", "a", STALE);
    await addDerivative("v1", "b", STALE);
    const error = new Error("s3 down");
    const deleteSpy = vi.spyOn(blob, "delete").mockRejectedValueOnce(error);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await vacuumDerivatives(t.db, blob, NOW)).toEqual({ deleted: 2, failed: 1 });
      expect(await derivativeRows("v1")).toEqual([]);
      expect(deleteSpy).toHaveBeenCalledTimes(2);
      // 一覧の順番は決まっていないので、失敗した key は呼び出しから取る
      const [failedKey, deletedKey] = deleteSpy.mock.calls.map(([keys]) => keys[0]!);
      expect([failedKey, deletedKey].sort()).toEqual(["v1/d/a", "v1/d/b"]);
      expect(await blob.head(failedKey!)).toEqual({ size: 1 });
      expect(await blob.head(deletedKey!)).toBe(null);
      expect(errorSpy).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(failedKey!), error);
    } finally {
      errorSpy.mockRestore();
      deleteSpy.mockRestore();
    }
  });

  test("rejects on a DB error without deleting the object", async () => {
    await addImage("v1");
    await addDerivative("v1", "a", STALE);
    const deleteSpy = vi.spyOn(blob, "delete");
    deleteRowMock.mockRejectedValueOnce(new Error("db down"));
    try {
      await expect(vacuumDerivatives(t.db, blob, NOW)).rejects.toThrow("db down");
      expect(deleteSpy).not.toHaveBeenCalled();
    } finally {
      deleteRowMock.mockReset();
      deleteSpy.mockRestore();
    }
  });

  test.each([
    {
      name: "used",
      change: async () => {
        expect(await getDerivative(t.db, "v1", "a")).not.toBe(null);
      },
      rows: 1,
      object: { size: 1 },
    },
    {
      name: "removed with its image",
      change: async () => {
        expect(await removeImage(t.db, blob, "v1", adminId)).toBe(true);
      },
      rows: 0,
      object: null,
    },
  ])("does not count a derivative $name after listing", async ({ change, rows, object }) => {
    await addImage("v1");
    await addDerivative("v1", "a", STALE);
    listMock.mockImplementationOnce(async (...args) => {
      const found = await realList(...args);
      expect(found).toHaveLength(1);
      await change();
      return found;
    });
    try {
      expect(await vacuumDerivatives(t.db, blob, NOW)).toEqual({ deleted: 0, failed: 0 });
      expect(await derivativeCount("v1")).toBe(rows);
      expect(await blob.head("v1/d/a")).toEqual(object);
    } finally {
      listMock.mockReset();
    }
  });

  test("saveDerivative waits for a running vacuum and keeps both row and object", async () => {
    await addImage("v1");
    await addDerivative("v1", "a", STALE);
    const [oldRow] = await derivativeRows("v1");
    const hold = holdBlobDelete();
    const putSpy = vi.spyOn(blob, "put");
    const ops: Promise<unknown>[] = [];
    try {
      const vacuum = vacuumDerivatives(t.db, blob, NOW);
      ops.push(vacuum);
      await vi.waitFor(() => expect(hold.spy).toHaveBeenCalledTimes(1));
      const save = saveDerivative(t.db, blob, "v1", "a", webp([5, 6]));
      ops.push(save);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(putSpy).not.toHaveBeenCalled();

      hold.open();
      expect(await vacuum).toEqual({ deleted: 1, failed: 0 });
      expect(await save).toBe(true);
      const rows = await derivativeRows("v1");
      expect(rows).toEqual([{ id: expect.any(String), key: "a" }]);
      expect(rows[0]!.id).not.toBe(oldRow!.id);
      expect(await blob.head("v1/d/a")).toEqual({ size: 2 });
    } finally {
      hold.open();
      await Promise.allSettled(ops);
      putSpy.mockRestore();
      hold.spy.mockRestore();
    }
  });

  test("removeImage waits for a running vacuum and leaves nothing behind", async () => {
    await addImage("v1");
    await addDerivative("v1", "a", STALE);
    const hold = holdBlobDelete();
    const ops: Promise<unknown>[] = [];
    try {
      const vacuum = vacuumDerivatives(t.db, blob, NOW);
      ops.push(vacuum);
      await vi.waitFor(() => expect(hold.spy).toHaveBeenCalledTimes(1));
      const remove = removeImage(t.db, blob, "v1", adminId);
      ops.push(remove);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await imageCount("v1")).toBe(1);

      hold.open();
      expect(await vacuum).toEqual({ deleted: 1, failed: 0 });
      expect(await remove).toBe(true);
      expect(await imageCount("v1")).toBe(0);
      expect(await derivativeCount("v1")).toBe(0);
      for (const key of ["v1/master", "v1/original", "v1/d/a"]) {
        expect(await blob.head(key), key).toBe(null);
      }
    } finally {
      hold.open();
      await Promise.allSettled(ops);
      hold.spy.mockRestore();
    }
  });

  test("two concurrent runs delete the same derivative once", async () => {
    await addImage("v1");
    await addDerivative("v1", "a", STALE);
    const gate = createGate();
    const found: number[] = [];
    listMock.mockImplementation(async (...args) => {
      const rows = await realList(...args);
      found.push(rows.length);
      await gate.opened;
      return rows;
    });
    const deleteSpy = vi.spyOn(blob, "delete");
    const runs: Array<ReturnType<typeof vacuumDerivatives>> = [];
    try {
      runs.push(vacuumDerivatives(t.db, blob, NOW), vacuumDerivatives(t.db, blob, NOW));
      await vi.waitFor(() => expect(found).toEqual([1, 1]));
      gate.open();

      const results = await Promise.all(runs);
      expect(results.reduce((n, r) => n + r.deleted, 0)).toBe(1);
      expect(results.reduce((n, r) => n + r.failed, 0)).toBe(0);
      expect(deleteSpy).toHaveBeenCalledTimes(1);
    } finally {
      gate.open();
      await Promise.allSettled(runs);
      deleteSpy.mockRestore();
      listMock.mockReset();
    }
  });
});
