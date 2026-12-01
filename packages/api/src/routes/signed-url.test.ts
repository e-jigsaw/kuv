import type { Hono } from "hono";
import sharp from "sharp";
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createApp } from "../app";
import { createMemoryBlobStore, fileKey, type BlobStore } from "../services/blob-store";
import { hashPassword } from "../auth/password";
import { signImageUrl } from "../auth/signed-url";
import { seedAdmin, startTestDb, type TestDb } from "../test/db";
import type { AppBindings } from "../types";

const SECRET = "test-secret";
let tdb: TestDb;
let app: Hono<AppBindings>;
let blob: BlobStore;
let cookie: string;

beforeAll(async () => {
  process.env.KUV_JWT_SECRET = SECRET;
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

// テストごとに固有の bytes にして dedupe を避ける
function uniqueImage(format: "png" | "webp" | "avif", seed: number): Promise<Buffer> {
  return sharp({
    create: { width: 4, height: 4, channels: 3, background: { r: seed, g: 3, b: 5 } },
  })
    .toFormat(format)
    .toBuffer();
}

async function upload(buf: Buffer, type: string): Promise<string> {
  const fd = new FormData();
  fd.append("file", new File([buf], "u", { type }));
  const res = await app.request("/api/image", {
    method: "POST",
    headers: { Cookie: cookie },
    body: fd,
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

interface Issued {
  url: string;
  expires_at: string;
  variant: "master" | "original";
  filetype: string;
}

async function issue(id: string): Promise<Issued> {
  const res = await app.request(`/api/image/${id}/signed-url`, {
    method: "POST",
    headers: { Cookie: cookie },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as Issued;
}

async function setKeepOriginal(on: boolean) {
  const res = await app.request("/api/settings", {
    method: "PUT",
    headers: { Cookie: cookie, "content-type": "application/json" },
    body: JSON.stringify({ keep_original: on }),
  });
  expect(res.status).toBe(200);
}

describe("issue", () => {
  test("requires auth (401) and 404 for unknown id", async () => {
    const anon = await app.request("/api/image/whatever/signed-url", { method: "POST" });
    expect(anon.status).toBe(401);
    const missing = await app.request("/api/image/nope/signed-url", {
      method: "POST",
      headers: { Cookie: cookie },
    });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "not found" });
  });

  test("master only: issues a master URL that serves without cookie", async () => {
    const id = await upload(await uniqueImage("png", 11), "image/png");
    const issued = await issue(id);
    expect(issued.variant).toBe("master");
    expect(issued.filetype).toBe("image/png");
    expect(issued.url).toMatch(
      new RegExp(`^/i/${id}\\.png\\?exp=\\d+&sig=[A-Za-z0-9_-]{43}$`),
    );
    const res = await app.request(issued.url);
    expect(res.status).toBe(200);
    const body = Buffer.from(await res.arrayBuffer());
    expect(Buffer.compare(body, (await blob.get(fileKey(id, "master")))!)).toBe(0);
  });

  test("with original: issues an original URL", async () => {
    await setKeepOriginal(true);
    try {
      const id = await upload(await uniqueImage("webp", 12), "image/webp");
      const issued = await issue(id);
      expect(issued.variant).toBe("original");
      expect(issued.url).toMatch(
        new RegExp(`^/i/${id}\\.webp\\?variant=original&exp=\\d+&sig=[A-Za-z0-9_-]{43}$`),
      );
      const res = await app.request(issued.url);
      expect(res.status).toBe(200);
      const body = Buffer.from(await res.arrayBuffer());
      expect(createHash("sha256").update(body).digest("hex")).toBe(id);
    } finally {
      await setKeepOriginal(false);
    }
  });

  test("with original: issues an .avif original URL", async () => {
    await setKeepOriginal(true);
    try {
      const id = await upload(await uniqueImage("avif", 15), "image/avif");
      const issued = await issue(id);
      expect(issued.variant).toBe("original");
      expect(issued.url).toMatch(
        new RegExp(`^/i/${id}\\.avif\\?variant=original&exp=\\d+&sig=[A-Za-z0-9_-]{43}$`),
      );
      const res = await app.request(issued.url);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/avif");
      const body = Buffer.from(await res.arrayBuffer());
      expect(createHash("sha256").update(body).digest("hex")).toBe(id);
    } finally {
      await setKeepOriginal(false);
    }
  });

  test("unmapped master filetype (qoi): issues an extensionless URL that serves", async () => {
    const id = await upload(await uniqueImage("png", 14), "image/png");
    await tdb.pool.query(
      "update image_file set filetype = 'image/qoi' where image_id = $1 and variant = 'master'",
      [id],
    );
    const issued = await issue(id);
    expect(issued.filetype).toBe("image/qoi");
    expect(issued.variant).toBe("master");
    expect(issued.url).toMatch(new RegExp(`^/i/${id}\\?exp=\\d+&sig=[A-Za-z0-9_-]{43}$`));
    const res = await app.request(issued.url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/qoi");
    const body = Buffer.from(await res.arrayBuffer());
    expect(Buffer.compare(body, (await blob.get(fileKey(id, "master")))!)).toBe(0);
    // 同じ署名は拡張子付きでは通らない
    const q = new URL(issued.url, "http://x").search;
    expect((await app.request(`/i/${id}.png${q}`)).status).toBe(401);
  });

  test("expires 600 seconds after issue and expires_at matches exp", async () => {
    const id = await upload(await uniqueImage("png", 13), "image/png");
    const before = Date.now();
    const issued = await issue(id);
    const after = Date.now();
    const exp = Number(new URL(issued.url, "http://x").searchParams.get("exp"));
    expect(exp).toBeGreaterThanOrEqual(Math.floor(before / 1000) + 600);
    expect(exp).toBeLessThanOrEqual(Math.floor(after / 1000) + 600);
    expect(Date.parse(issued.expires_at) / 1000).toBe(exp);
  });
});

describe("serve", () => {
  test("expired signature returns 401", async () => {
    const id = await upload(await uniqueImage("png", 21), "image/png");
    const exp = Math.floor(Date.now() / 1000) - 10;
    const sig = signImageUrl({ id, ext: "png", variant: "master", exp }, SECRET);
    const res = await app.request(`/i/${id}.png?exp=${exp}&sig=${sig}`);
    expect(res.status).toBe(401);

    // 同じ組み立てで未来の exp なら通る（401 は期限切れのみが原因）
    const futureExp = Math.floor(Date.now() / 1000) + 60;
    const futureSig = signImageUrl({ id, ext: "png", variant: "master", exp: futureExp }, SECRET);
    const ok = await app.request(`/i/${id}.png?exp=${futureExp}&sig=${futureSig}`);
    expect(ok.status).toBe(200);
  });

  test("tampered URLs return 401 without cookie", async () => {
    const id = await upload(await uniqueImage("png", 22), "image/png");
    const other = await upload(await uniqueImage("png", 23), "image/png");
    const master = (await issue(id)).url;
    const params = new URL(master, "http://x").searchParams;
    const exp = params.get("exp")!;
    const sig = params.get("sig")!;

    await setKeepOriginal(true);
    let original: string;
    try {
      const oid = await upload(await uniqueImage("webp", 24), "image/webp");
      original = (await issue(oid)).url;
    } finally {
      await setKeepOriginal(false);
    }

    const cases: Record<string, string> = {
      "no sig": `/i/${id}.png?exp=${exp}`,
      "no exp": `/i/${id}.png?sig=${sig}`,
      "exp+1": `/i/${id}.png?exp=${Number(exp) + 1}&sig=${sig}`,
      "other id": `/i/${other}.png?exp=${exp}&sig=${sig}`,
      "ext changed": `/i/${id}.webp?exp=${exp}&sig=${sig}`,
      "no ext": `/i/${id}?exp=${exp}&sig=${sig}`,
      "variant added to master": `${master}&variant=original`,
      "variant removed from original": original.replace("variant=original&", ""),
      "variant=master prepended to original": original.replace(
        "?variant=original",
        "?variant=master&variant=original",
      ),
    };
    for (const [name, url] of Object.entries(cases)) {
      const res = await app.request(url);
      expect(res.status, name).toBe(401);
    }
  });

  test("transform parameters return 401 even with a valid signature", async () => {
    const master = (await issue(await upload(await uniqueImage("png", 29), "image/png"))).url;
    await setKeepOriginal(true);
    try {
      const issued = await issue(await upload(await uniqueImage("webp", 30), "image/webp"));
      expect(issued.variant).toBe("original");
      for (const url of [master, issued.url]) {
        for (const extra of ["&w=320", "&w=", "&fit=square", "&q=75"]) {
          expect((await app.request(`${url}${extra}`)).status, `${url}${extra}`).toBe(401);
        }
        expect((await app.request(url)).status, url).toBe(200);
      }
    } finally {
      await setKeepOriginal(false);
    }
  });

  test("signature does not open other routes", async () => {
    const id = await upload(await uniqueImage("png", 25), "image/png");
    const q = new URL((await issue(id)).url, "http://x").search;
    expect((await app.request(`/api/image/${id}${q}`)).status).toBe(401);
    expect((await app.request(`/api/image/${id}${q}`, { method: "DELETE" })).status).toBe(401);
    expect(
      (await app.request(`/api/image/${id}/signed-url${q}`, { method: "POST" })).status,
    ).toBe(401);
  });

  test("cache-control: signature-only is no-store, cookie keeps immutable", async () => {
    const id = await upload(await uniqueImage("png", 26), "image/png");
    const { url } = await issue(id);
    const signed = await app.request(url);
    expect(signed.status).toBe(200);
    expect(signed.headers.get("cache-control")).toBe("private, no-store");

    const plain = await app.request(`/i/${id}.png`, { headers: { Cookie: cookie } });
    expect(plain.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  });

  test("cookie auth with a broken signature still serves as before", async () => {
    const id = await upload(await uniqueImage("png", 27), "image/png");
    const res = await app.request(`/i/${id}.png?exp=1&sig=x`, { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  });

  test("missing blob after issue returns 404", async () => {
    const id = await upload(await uniqueImage("png", 28), "image/png");
    const { url } = await issue(id);
    await blob.delete([fileKey(id, "master")]);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await app.request(url)).status).toBe(404);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("API key in the query", () => {
  test("?key= does not open /i/*, and a valid signed URL still works with it", async () => {
    const id = await upload(await uniqueImage("png", 31), "image/png");
    const created = await app.request("/api/apikey", {
      method: "POST",
      headers: { Cookie: cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "query" }),
    });
    expect(created.status).toBe(200);
    const { key } = ((await created.json()) as { apikey: { key: string } }).apikey;

    expect((await app.request(`/i/${id}?key=${key}`)).status).toBe(401);
    const header = await app.request(`/i/${id}`, {
      headers: { Authorization: `Api-Key ${key}` },
    });
    expect(header.status).toBe(200);

    const signed = await app.request(`${(await issue(id)).url}&key=${key}`);
    expect(signed.status).toBe(200);
    // key ではなく署名で通っている
    expect(signed.headers.get("cache-control")).toBe("private, no-store");
  });
});
