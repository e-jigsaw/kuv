import type { Hono } from "hono";
import { sign } from "hono/jwt";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createApp } from "../app";
import { createMemoryBlobStore } from "../services/blob-store";
import { hashApikey } from "../auth/apikey";
import { signAuthToken } from "../auth/jwt";
import { hashPassword } from "../auth/password";
import { createApikey } from "../db/apikey-queries";
import { seedAdmin, startTestDb, type TestDb } from "../test/db";
import type { AppBindings } from "../types";

let tdb: TestDb;
let app: Hono<AppBindings>;
let cookie: string;
let adminId: string;

beforeAll(async () => {
  process.env.KUV_JWT_SECRET = "test-secret";
  tdb = await startTestDb();
  adminId = await seedAdmin(tdb.db, "admin", await hashPassword("hunter2"));
  app = createApp(tdb.db, createMemoryBlobStore());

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

interface ApikeyJson {
  id: string;
  name: string;
  key_prefix: string;
  created: string;
  last_used: string | null;
}

type CreatedJson = ApikeyJson & { key: string };

test("create issues a 32-char alphanumeric key with default dated name", async () => {
  const res = await app.request("/api/apikey", {
    method: "POST",
    headers: { Cookie: cookie, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const { apikey } = (await res.json()) as { apikey: CreatedJson };
  expect(Object.keys(apikey).sort()).toEqual([
    "created",
    "id",
    "key",
    "key_prefix",
    "last_used",
    "name",
  ]);
  expect(apikey.key).toMatch(/^[A-Za-z0-9]{32}$/);
  expect(apikey.key_prefix).toBe(apikey.key.slice(0, 6));
  // 旧実装と同じ YYYY-MM-DD_<n> デフォルト名
  expect(apikey.name).toMatch(/^\d{4}-\d{2}-\d{2}_\d+$/);
  expect(apikey.last_used).toBe(null);
});

test("create accepts a custom name and the key authenticates via /api/auth/me", async () => {
  const res = await app.request("/api/apikey", {
    method: "POST",
    headers: { Cookie: cookie, "content-type": "application/json" },
    body: JSON.stringify({ name: "sharex" }),
  });
  const { apikey } = (await res.json()) as { apikey: CreatedJson };
  expect(apikey.name).toBe("sharex");

  // 発行した key で認証が通る（authMiddleware 連携の end-to-end）
  const me = await app.request("/api/auth/me", {
    headers: { Authorization: `Api-Key ${apikey.key}` },
  });
  expect(me.status).toBe(200);
  const json = (await me.json()) as { user: { username: string } };
  expect(json.user.username).toBe("admin");
});

test("list returns only the prefix, never the key or its hash", async () => {
  const key = "ListedKeyAAAAAAAAAAAAAAAAAAAAAAA";
  await createApikey(tdb.db, adminId, "listed", key);

  const res = await app.request("/api/apikey", {
    headers: { Cookie: cookie },
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).not.toContain(key);
  expect(text).not.toContain(hashApikey(key));

  const { apikeys } = JSON.parse(text) as { apikeys: ApikeyJson[] };
  expect(apikeys.length).toBeGreaterThanOrEqual(2);
  for (const k of apikeys) {
    expect(Object.keys(k).sort()).toEqual([
      "created",
      "id",
      "key_prefix",
      "last_used",
      "name",
    ]);
  }
  expect(apikeys.find((k) => k.name === "listed")!.key_prefix).toBe("Listed");
});

test("delete revokes the key and it no longer authenticates", async () => {
  const created = await app.request("/api/apikey", {
    method: "POST",
    headers: { Cookie: cookie, "content-type": "application/json" },
    body: JSON.stringify({ name: "doomed" }),
  });
  const { apikey } = (await created.json()) as { apikey: CreatedJson };

  const del = await app.request(`/api/apikey/${apikey.id}`, {
    method: "DELETE",
    headers: { Cookie: cookie },
  });
  expect(del.status).toBe(200);

  // 失効後はその key で認証できない
  const me = await app.request("/api/auth/me", {
    headers: { Authorization: `Api-Key ${apikey.key}` },
  });
  expect(me.status).toBe(401);
});

test("delete with a non-uuid id returns 404 (no pg error)", async () => {
  const res = await app.request("/api/apikey/not-a-uuid", {
    method: "DELETE",
    headers: { Cookie: cookie },
  });
  expect(res.status).toBe(404);
});

test("delete with a missing uuid returns 404", async () => {
  const res = await app.request(
    "/api/apikey/00000000-0000-0000-0000-000000000000",
    { method: "DELETE", headers: { Cookie: cookie } },
  );
  expect(res.status).toBe(404);
});

describe("login requirement", () => {
  const KEY = "LoginTestKeyAAAAAAAAAAAAAAAAAAAA";
  const apiKeyHeader = { Authorization: `Api-Key ${KEY}` };

  let targetId: string;

  beforeAll(async () => {
    await createApikey(tdb.db, adminId, "auth", KEY);
    targetId = (await createApikey(tdb.db, adminId, "target", "target-key")).id;
  });

  async function rowIds(): Promise<string[]> {
    const { rows } = await tdb.pool.query("select id from apikey order by id");
    return rows.map((r) => r.id);
  }

  const routes = [
    { route: "list", method: "GET", path: () => "/api/apikey" },
    { route: "create", method: "POST", path: () => "/api/apikey" },
    { route: "delete", method: "DELETE", path: () => `/api/apikey/${targetId}` },
  ];

  // どれも有効な API key と組み合わせる
  const unusableCookies = [
    { name: "no cookie", token: async () => null },
    { name: "a malformed cookie", token: async () => "broken" },
    {
      name: "a cookie signed with another secret",
      token: () => signAuthToken(adminId, "another-secret"),
    },
    {
      name: "an expired cookie",
      token: () =>
        sign({ uid: adminId, exp: Math.floor(Date.now() / 1000) - 10 }, "test-secret"),
    },
    {
      name: "a cookie for a missing user",
      token: () => signAuthToken("00000000-0000-0000-0000-000000000000", "test-secret"),
    },
  ];

  describe.each(routes)("$route", ({ method, path }) => {
    test("returns 401 without auth, even with ?key=", async () => {
      const before = await rowIds();
      for (const url of [path(), `${path()}?key=${KEY}`]) {
        const res = await app.request(url, { method });
        expect(res.status, url).toBe(401);
        expect(await res.json()).toEqual({ error: "unauthorized" });
      }
      expect(await rowIds()).toEqual(before);
    });

    test.each(unusableCookies)("returns 403 for an API key with $name", async ({ token }) => {
      const before = await rowIds();
      const value = await token();
      const res = await app.request(path(), {
        method,
        headers: value === null ? apiKeyHeader : { ...apiKeyHeader, Cookie: `kuv_jwt=${value}` },
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "login required" });
      expect(await rowIds()).toEqual(before);
    });
  });

  // delete が対象の行を消すので、拒否のテストより後に置く
  test.each(routes)("$route works with a cookie and an API key", async ({ method, path }) => {
    const res = await app.request(path(), {
      method,
      headers: { ...apiKeyHeader, Cookie: cookie },
    });
    expect(res.status).toBe(200);
  });

  test("other routes still accept an API key alone", async () => {
    const res = await app.request("/api/image/list", { headers: apiKeyHeader });
    expect(res.status).toBe(200);
  });
});
