import type { Hono } from "hono";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { createApp } from "../app";
import { hashPassword } from "../auth/password";
import { deleteStaleDerivative } from "../db/image-queries";
import { createMemoryBlobStore, derivativeBlobKey, type BlobStore } from "../services/blob-store";
import { derivativeKey } from "../services/image-transform";
import { seedAdmin, startTestDb, type TestDb } from "../test/db";
import { fixture } from "../test/fixtures";
import type { AppBindings } from "../types";

// DB エラーを起こすための差し替え。普段の動きは本物のまま
vi.mock("../db/image-queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/image-queries")>();
  return { ...actual, deleteStaleDerivative: vi.fn(actual.deleteStaleDerivative) };
});

const DAY_MS = 24 * 60 * 60 * 1000;
const VACUUM = "/api/image/derivatives/vacuum";

let tdb: TestDb;
let app: Hono<AppBindings>;
let blob: BlobStore;
let cookie: string;
let apikey: string;
let logSpy: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  process.env.KUV_JWT_SECRET = "test-secret";
  tdb = await startTestDb();
  await seedAdmin(tdb.db, "admin", await hashPassword("hunter2"));
  app = createApp(tdb.db, createMemoryBlobStore());

  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "hunter2" }),
  });
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;

  const created = await app.request("/api/apikey", {
    method: "POST",
    headers: { Cookie: cookie, "content-type": "application/json" },
    body: JSON.stringify({ name: "vacuum" }),
  });
  expect(created.status).toBe(200);
  apikey = ((await created.json()) as { apikey: { key: string } }).apikey.key;
});

afterAll(async () => {
  await tdb.teardown();
});

beforeEach(() => {
  // 完了ログでテスト出力が汚れないようにしつつ、内容を確かめられるようにする
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  blob = createMemoryBlobStore();
  app = createApp(tdb.db, blob);
});

// vacuum は DB 全体が対象なので、次のテストの件数に混ざらないように毎回消す
afterEach(async () => {
  logSpy.mockRestore();
  await tdb.pool.query("delete from image");
});

async function upload(): Promise<string> {
  const fd = new FormData();
  fd.append("file", new File([await fixture("red.png")], "red.png", { type: "image/png" }));
  const res = await app.request("/api/image", {
    method: "POST",
    headers: { Cookie: cookie },
    body: fd,
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

async function get(path: string): Promise<Response> {
  return app.request(`/i/${path}`, { headers: { Cookie: cookie } });
}

async function setAge(id: string, days: number) {
  await tdb.pool.query("update image_derivative set last_read = $2 where image_id = $1", [
    id,
    new Date(Date.now() - days * DAY_MS),
  ]);
}

async function derivativeCount(id: string): Promise<number> {
  const { rows } = await tdb.pool.query(
    "select count(*)::int as n from image_derivative where image_id = $1",
    [id],
  );
  return rows[0].n;
}

// /i で derivative を 1 件作り、最後の利用を days 日前にする
async function addDerivative(days: number): Promise<{ id: string; objectKey: string }> {
  const id = await upload();
  expect((await get(`${id}.webp`)).status).toBe(200);
  await setAge(id, days);
  return { id, objectKey: derivativeBlobKey(id, derivativeKey("image/webp")) };
}

test("vacuum without auth returns 401 and deletes nothing", async () => {
  const { id, objectKey } = await addDerivative(15);
  const res = await app.request(VACUUM, { method: "POST" });
  expect(res.status).toBe(401);
  // 完了ログは認証に通った実行だけ
  expect(logSpy).not.toHaveBeenCalled();
  expect(await derivativeCount(id)).toBe(1);
  expect(await blob.head(objectKey)).not.toBe(null);
});

test("a successful vacuum logs the counts once", async () => {
  await addDerivative(15);
  const res = await app.request(VACUUM, { method: "POST", headers: { Cookie: cookie } });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ deleted: 1, failed: 0 });
  expect(logSpy).toHaveBeenCalledExactlyOnceWith("derivative vacuum finished: deleted=1 failed=0");
});

test.each([
  { name: "a cookie", headers: () => ({ Cookie: cookie }) },
  { name: "an API key", headers: () => ({ Authorization: `Api-Key ${apikey}` }) },
])("vacuum with $name deletes a stale derivative", async ({ headers }) => {
  const { id, objectKey } = await addDerivative(15);
  const res = await app.request(VACUUM, { method: "POST", headers: new Headers(headers()) });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ deleted: 1, failed: 0 });
  expect(await derivativeCount(id)).toBe(0);
  expect(await blob.head(objectKey)).toBe(null);
});

test("the request cannot change the retention period", async () => {
  const { id, objectKey } = await addDerivative(13);
  const res = await app.request(`${VACUUM}?days=0`, {
    method: "POST",
    headers: { Cookie: cookie, "content-type": "application/json" },
    body: JSON.stringify({ days: 0 }),
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ deleted: 0, failed: 0 });
  expect(await derivativeCount(id)).toBe(1);
  expect(await blob.head(objectKey)).not.toBe(null);
});

test("vacuumed derivatives are regenerated on the next request", async () => {
  const id = await upload();
  const derivatives = [
    { path: `${id}.webp`, objectKey: derivativeBlobKey(id, derivativeKey("image/webp")) },
    {
      path: `${id}.webp?w=320`,
      objectKey: derivativeBlobKey(id, derivativeKey("image/webp", { w: 320 })),
    },
  ];
  for (const { path } of derivatives) expect((await get(path)).status, path).toBe(200);
  expect(await derivativeCount(id)).toBe(2);
  await setAge(id, 15);

  const res = await app.request(VACUUM, { method: "POST", headers: { Cookie: cookie } });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ deleted: 2, failed: 0 });
  expect(await derivativeCount(id)).toBe(0);
  for (const { objectKey } of derivatives) expect(await blob.head(objectKey)).toBe(null);

  for (const { path, objectKey } of derivatives) {
    expect((await get(path)).status, path).toBe(200);
    expect(await blob.head(objectKey), path).not.toBe(null);
  }
  expect(await derivativeCount(id)).toBe(2);
});

test("a DB error returns 500", async () => {
  await addDerivative(15);
  const error = new Error("db down");
  const deleteRowMock = vi.mocked(deleteStaleDerivative).mockRejectedValueOnce(error);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const res = await app.request(VACUUM, { method: "POST", headers: { Cookie: cookie } });
    expect(res.status).toBe(500);
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(error);
    // 失敗した実行では完了ログを出さない
    expect(logSpy).not.toHaveBeenCalled();
  } finally {
    errorSpy.mockRestore();
    deleteRowMock.mockReset();
  }
});
