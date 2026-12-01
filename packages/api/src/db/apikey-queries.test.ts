import { afterAll, beforeAll, expect, test } from "vitest";
import { apikeyPrefix, hashApikey } from "../auth/apikey";
import { seedAdmin, startTestDb, type TestDb } from "../test/db";
import { createApikey, deleteApikey, listApikeys } from "./apikey-queries";

let t: TestDb;
let adminId: string;

beforeAll(async () => {
  t = await startTestDb();
  adminId = await seedAdmin(t.db, "admin", "hash");
});

afterAll(async () => {
  await t.teardown();
});

test("createApikey returns the entry without the key or its hash", async () => {
  const row = await createApikey(t.db, adminId, "sharex", "key-abc");
  expect(row).toEqual({
    id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    name: "sharex",
    keyPrefix: "key-ab",
    created: expect.any(Date),
    lastUsed: null,
  });
});

test("createApikey stores only the hash and the prefix", async () => {
  const key = "PlaintextAAAAAAAAAAAAAAAAAAAAAAA";
  const { id } = await createApikey(t.db, adminId, "stored", key);
  const { rows } = await t.pool.query(
    "select key_hash, key_prefix, apikey::text as row_text from apikey where id = $1",
    [id],
  );
  expect(rows).toHaveLength(1);
  expect(rows[0].key_hash).toBe(hashApikey(key));
  expect(rows[0].key_prefix).toBe(apikeyPrefix(key));
  expect(rows[0].row_text).toContain(hashApikey(key)); // 全列が入っていることの確認
  expect(rows[0].row_text).not.toContain(key);
  await deleteApikey(t.db, id, adminId);
});

test("listApikeys returns own keys newest first", async () => {
  await new Promise((r) => setTimeout(r, 20));
  await createApikey(t.db, adminId, "second", "key-def");
  const rows = await listApikeys(t.db, adminId);
  expect(rows).toEqual(
    [
      ["second", "key-de"],
      ["sharex", "key-ab"],
    ].map(([name, keyPrefix]) => ({
      id: expect.any(String),
      name,
      keyPrefix,
      created: expect.any(Date),
      lastUsed: null,
    })),
  );
});

test("deleteApikey removes only the owner's key", async () => {
  const row = await createApikey(t.db, adminId, "doomed", "key-ghi");
  // 別ユーザーでは消えない
  expect(
    await deleteApikey(t.db, row.id, "00000000-0000-0000-0000-000000000000"),
  ).toBe(false);
  // 所有者なら消える
  expect(await deleteApikey(t.db, row.id, adminId)).toBe(true);
  const rows = await listApikeys(t.db, adminId);
  expect(rows.find((r) => r.id === row.id)).toBeUndefined();
});
