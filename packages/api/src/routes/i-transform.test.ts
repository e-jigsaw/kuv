import type { Hono } from "hono";
import { createHash } from "node:crypto";
import sharp from "sharp";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
  type MockInstance,
} from "vitest";
import { createApp } from "../app";
import { hashPassword } from "../auth/password";
import { getDerivative } from "../db/image-queries";
import {
  createMemoryBlobStore,
  derivativeBlobKey,
  fileKey,
  type BlobStore,
} from "../services/blob-store";
import { convertImage } from "../services/image-convert";
import { derivativeKey } from "../services/image-transform";
import { seedAdmin, startTestDb, type TestDb } from "../test/db";
import type { AppBindings } from "../types";

vi.mock("../services/image-convert", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/image-convert")>();
  return { ...actual, convertImage: vi.fn(actual.convertImage) };
});

// 並行テストで「derivative を探し終えた（= 生成待ちに入った）」ことを見るための監視。動きは本物のまま
vi.mock("../db/image-queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../db/image-queries")>();
  return { ...actual, getDerivative: vi.fn(actual.getDerivative) };
});

const { convertImage: realConvert } = await vi.importActual<
  typeof import("../services/image-convert")
>("../services/image-convert");

const convertMock = vi.mocked(convertImage);
const lookupMock = vi.mocked(getDerivative);

let tdb: TestDb;
let app: Hono<AppBindings>;
let blob: BlobStore;
let cookie: string;
let getSpy: MockInstance<BlobStore["get"]>;

beforeAll(async () => {
  process.env.KUV_JWT_SECRET = "test-secret";
  tdb = await startTestDb();
  await seedAdmin(tdb.db, "admin", await hashPassword("hunter2"));
  blob = createMemoryBlobStore();
  app = createApp(tdb.db, blob);

  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "hunter2" }),
  });
  cookie = res.headers.get("set-cookie")!.split(";")[0]!;
});

afterAll(async () => {
  await tdb.teardown();
});

beforeEach(() => {
  convertMock.mockReset();
  convertMock.mockImplementation(realConvert);
  lookupMock.mockClear();
  getSpy = vi.spyOn(blob, "get");
});

afterEach(() => {
  getSpy.mockRestore();
});

// 呼ぶたびに違う内容の画像を上げて dedupe を避ける
let seed = 0;
async function upload(format: "png" | "webp" = "png"): Promise<string> {
  seed++;
  const buf = await sharp({
    create: { width: 1000, height: 400, channels: 3, background: { r: seed, g: 20, b: 200 } },
  })
    .toFormat(format, format === "webp" ? { lossless: true } : {})
    .toBuffer();
  const fd = new FormData();
  fd.append("file", new File([buf], `u.${format}`, { type: `image/${format}` }));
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

async function remove(id: string): Promise<Response> {
  return app.request(`/api/image/${id}`, { method: "DELETE", headers: { Cookie: cookie } });
}

async function bodyOf(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer());
}

async function derivativeCount(id: string): Promise<number> {
  const { rows } = await tdb.pool.query(
    "select count(*)::int as n from image_derivative where image_id = $1",
    [id],
  );
  return rows[0].n;
}

function masterReads(id: string): number {
  return getSpy.mock.calls.filter(([key]) => key === fileKey(id, "master")).length;
}

// n 件が derivative を探し終えて、生成（またはその待ち）に進むまで待つ
async function waitForLookups(n: number) {
  await vi.waitFor(() => {
    expect(lookupMock.mock.settledResults.filter((r) => r.type === "fulfilled")).toHaveLength(n);
  });
}

// open するまで止まる門。止めたテストは必ず finally で openAll を呼ぶ（枠が残ると後のテストが固まる）
function createGate() {
  const waiters: Array<() => void> = [];
  let opened = false;
  return {
    async wait() {
      if (!opened) await new Promise<void>((resolve) => waiters.push(resolve));
    },
    openOne() {
      waiters.shift()?.();
    },
    openAll() {
      opened = true;
      for (const resolve of waiters.splice(0)) resolve();
    },
  };
}

function holdConversions() {
  const gate = createGate();
  convertMock.mockImplementation(async (...args) => {
    await gate.wait();
    return realConvert(...args);
  });
  return gate;
}

test("serves a square thumbnail with the usual cache headers", async () => {
  const id = await upload();
  const res = await get(`${id}.webp?w=320&fit=square&q=75`);
  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/webp");
  expect(res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  expect(await sharp(await bodyOf(res)).metadata()).toMatchObject({
    format: "webp",
    width: 320,
    height: 320,
  });
});

test("transforms with an API key", async () => {
  const id = await upload();
  const created = await app.request("/api/apikey", {
    method: "POST",
    headers: { Cookie: cookie, "content-type": "application/json" },
    body: JSON.stringify({ name: "transform" }),
  });
  expect(created.status).toBe(200);
  const { apikey } = (await created.json()) as { apikey: { key: string } };

  const res = await app.request(`/i/${id}.webp?w=320&fit=square&q=75`, {
    headers: { Authorization: `Api-Key ${apikey.key}` },
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
});

test("no extension and the master's extension share one derivative", async () => {
  const id = await upload();
  for (const path of [`${id}?w=320`, `${id}.png?w=320`]) {
    const res = await get(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(await sharp(await bodyOf(res)).metadata()).toMatchObject({ format: "png", width: 320 });
  }
  expect(await derivativeCount(id)).toBe(1);
  expect(convertMock).toHaveBeenCalledTimes(1);
});

test("q alone re-encodes the same format without resizing", async () => {
  const id = await upload("webp");
  const res = await get(`${id}.webp?q=50`);
  expect(res.status).toBe(200);
  expect(await sharp(await bodyOf(res)).metadata()).toMatchObject({
    format: "webp",
    width: 1000,
    height: 400,
  });
  expect(await derivativeCount(id)).toBe(1);
});

test("each condition is stored separately and the plain key is unchanged", async () => {
  const id = await upload();
  for (const suffix of ["", "?w=320", "?w=320&fit=square", "?w=320&q=75"]) {
    expect((await get(`${id}.webp${suffix}`)).status, suffix).toBe(200);
  }
  expect(await derivativeCount(id)).toBe(4);
  const plainKey = createHash("sha256").update("image/webp").digest("hex");
  expect(await blob.head(derivativeBlobKey(id, plainKey))).not.toBe(null);
});

test.each([
  "?w=",
  "?w=641",
  "?fit=square",
  "?w=320&fit=cover",
  "?q=80",
  ".png?q=75",
  ".gif?q=75",
  "?q=75",
  "?variant=original&w=320",
])("rejects %s with 400 before converting", async (suffix) => {
  const id = await upload();
  expect((await get(`${id}${suffix}`)).status).toBe(400);
  expect(convertMock).not.toHaveBeenCalled();
});

test("rejects transforms of an unsupported master without reading it", async () => {
  const id = await upload();
  await tdb.pool.query(
    "update image_file set filetype = 'image/qoi' where image_id = $1 and variant = 'master'",
    [id],
  );
  expect((await get(`${id}?w=320`)).status).toBe(400);
  expect((await get(`${id}.webp?w=320`)).status).toBe(400);
  expect(getSpy).not.toHaveBeenCalled();
});

test("missing id and unknown extension stay 404 with transforms", async () => {
  const id = await upload();
  expect((await get(`${"0".repeat(64)}.webp?w=320`)).status).toBe(404);
  expect((await get(`${id}.svg?w=320`)).status).toBe(404);
});

test.each([
  { suffix: ".webp", transform: {} },
  { suffix: ".webp?w=320", transform: { w: 320 as const } },
])("the second request for $suffix does not read the master", async ({ suffix, transform }) => {
  const id = await upload();
  const first = await get(`${id}${suffix}`);
  expect(first.status).toBe(200);
  const firstBody = await bodyOf(first);
  getSpy.mockClear();

  const second = await get(`${id}${suffix}`);
  expect(second.status).toBe(200);
  expect(Buffer.compare(await bodyOf(second), firstBody)).toBe(0);
  expect(getSpy.mock.calls).toEqual([
    [derivativeBlobKey(id, derivativeKey("image/webp", transform))],
  ]);
});

test("a missing master object matters only when the derivative must be generated", async () => {
  const id = await upload();
  expect((await get(`${id}.webp?w=320`)).status).toBe(200);
  await blob.delete([fileKey(id, "master")]);
  expect((await get(`${id}.webp?w=320`)).status).toBe(200);

  await blob.delete([derivativeBlobKey(id, derivativeKey("image/webp", { w: 320 }))]);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect((await get(`${id}.webp?w=320`)).status).toBe(404);
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
      `blob missing for existing row: ${fileKey(id, "master")}`,
    );
  } finally {
    errorSpy.mockRestore();
  }
});

test("regenerates a transform whose object is missing", async () => {
  const id = await upload();
  const key = derivativeBlobKey(id, derivativeKey("image/webp", { w: 320 }));
  expect((await get(`${id}.webp?w=320`)).status).toBe(200);
  await blob.delete([key]);

  expect((await get(`${id}.webp?w=320`)).status).toBe(200);
  expect(await blob.head(key)).not.toBe(null);
  expect(await derivativeCount(id)).toBe(1);
});

test("concurrent requests for the same condition convert once", async () => {
  const id = await upload();
  const gate = holdConversions();
  const requests = Array.from({ length: 4 }, () => get(`${id}.webp?w=320`));
  try {
    await waitForLookups(4);
    await vi.waitFor(() => expect(convertMock).toHaveBeenCalledTimes(1));
    gate.openAll();
    expect((await Promise.all(requests)).map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect(convertMock).toHaveBeenCalledTimes(1);
    expect(await derivativeCount(id)).toBe(1);
  } finally {
    gate.openAll();
    await Promise.allSettled(requests);
  }
});

test("at most two master loads and conversions run at once", async () => {
  const id = await upload();
  const gate = holdConversions();
  const requests = [320, 640, 960].map((w) => get(`${id}.webp?w=${w}`));
  try {
    await waitForLookups(3);
    await vi.waitFor(() => expect(convertMock).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(convertMock).toHaveBeenCalledTimes(2);
    expect(masterReads(id)).toBe(2);

    gate.openOne();
    await vi.waitFor(() => expect(convertMock).toHaveBeenCalledTimes(3));
    expect(masterReads(id)).toBe(3);

    gate.openAll();
    expect((await Promise.all(requests)).map((r) => r.status)).toEqual([200, 200, 200]);
  } finally {
    gate.openAll();
    await Promise.allSettled(requests);
  }
});

test("cached derivatives and the untouched master do not need a slot", async () => {
  const id = await upload();
  expect((await get(`${id}.webp`)).status).toBe(200);
  convertMock.mockClear();

  const gate = holdConversions();
  const requests = [320, 640].map((w) => get(`${id}.webp?w=${w}`));
  try {
    await vi.waitFor(() => expect(convertMock).toHaveBeenCalledTimes(2));
    expect((await get(`${id}.webp`)).status).toBe(200);
    expect((await get(id)).status).toBe(200);
    expect(convertMock).toHaveBeenCalledTimes(2);
  } finally {
    gate.openAll();
    await Promise.allSettled(requests);
  }
});

test("the slot is free while the derivative is being saved", async () => {
  const id = await upload();
  const gate = createGate();
  const realPut = blob.put;
  const putSpy = vi.spyOn(blob, "put").mockImplementation(async (...args) => {
    await gate.wait();
    return realPut(...args);
  });
  const requests = [320, 640, 960].map((w) => get(`${id}.webp?w=${w}`));
  try {
    // 保存が 1 件も終わっていなくても 3 件目の変換が始まる
    await vi.waitFor(() => expect(convertMock).toHaveBeenCalledTimes(3));
    expect(await derivativeCount(id)).toBe(0);
    gate.openAll();
    expect((await Promise.all(requests)).map((r) => r.status)).toEqual([200, 200, 200]);
  } finally {
    gate.openAll();
    await Promise.allSettled(requests);
    putSpy.mockRestore();
  }
});

test("failed conversions return 500, free their slots and can be retried", async () => {
  const id = await upload();
  const paths = [`${id}.webp?w=320`, `${id}.webp?w=640`];
  convertMock
    .mockRejectedValueOnce(new Error("convert failed 1"))
    .mockRejectedValueOnce(new Error("convert failed 2"));
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const failed = await Promise.all(paths.map(get));
    expect(failed.map((r) => r.status)).toEqual([500, 500]);
    expect(errorSpy).toHaveBeenCalledTimes(2);
  } finally {
    errorSpy.mockRestore();
  }
  const retried = await Promise.all(paths.map(get));
  expect(retried.map((r) => r.status)).toEqual([200, 200]);
});

test("a failed save returns 500, leaves no row and can be retried", async () => {
  const id = await upload();
  const error = new Error("s3 down");
  const putSpy = vi.spyOn(blob, "put").mockRejectedValueOnce(error);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    expect((await get(`${id}.webp?w=320`)).status).toBe(500);
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(error);
    expect(await derivativeCount(id)).toBe(0);
    expect((await get(`${id}.webp?w=320`)).status).toBe(200);
  } finally {
    errorSpy.mockRestore();
    putSpy.mockRestore();
  }
});

test("deleting the image during conversion returns 404 and leaves nothing behind", async () => {
  const id = await upload();
  const gate = holdConversions();
  const request = get(`${id}.webp?w=320`);
  try {
    await vi.waitFor(() => expect(convertMock).toHaveBeenCalledTimes(1));
    expect((await remove(id)).status).toBe(200);
    gate.openAll();
    expect((await request).status).toBe(404);
    expect(await derivativeCount(id)).toBe(0);
    expect(
      await blob.head(derivativeBlobKey(id, derivativeKey("image/webp", { w: 320 }))),
    ).toBe(null);
  } finally {
    gate.openAll();
    await Promise.allSettled([request]);
  }
});

test("deleting the image while it waits for a slot returns 404 without converting", async () => {
  const busy = await upload();
  const id = await upload();
  const gate = holdConversions();
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const requests = [320, 640].map((w) => get(`${busy}.webp?w=${w}`));
  try {
    await vi.waitFor(() => expect(convertMock).toHaveBeenCalledTimes(2));
    const queued = get(`${id}.webp?w=320`);
    requests.push(queued);
    await waitForLookups(3);
    expect((await remove(id)).status).toBe(200);
    gate.openAll();

    expect((await queued).status).toBe(404);
    expect(convertMock).toHaveBeenCalledTimes(2);
    expect(await derivativeCount(id)).toBe(0);
    expect(
      await blob.head(derivativeBlobKey(id, derivativeKey("image/webp", { w: 320 }))),
    ).toBe(null);
    // 行ごと消えているので「行があるのに object が無い」のログは出さない
    expect(errorSpy).not.toHaveBeenCalled();
  } finally {
    gate.openAll();
    await Promise.allSettled(requests);
    errorSpy.mockRestore();
  }
});
