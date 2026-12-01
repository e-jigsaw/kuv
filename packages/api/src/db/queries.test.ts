import { afterAll, beforeAll, expect, test } from "vitest";
import { hashApikey } from "../auth/apikey";
import { seedAdmin, startTestDb, type TestDb } from "../test/db";
import { createApikey } from "./apikey-queries";
import { getUserById, getUserByUsername, resolveApikey, updatePassword } from "./queries";

let t: TestDb;
let adminId: string;

beforeAll(async () => {
  t = await startTestDb();
  adminId = await seedAdmin(t.db, "admin", "hash-value");
});

afterAll(async () => {
  await t.teardown();
});

test("getUserByUsername returns the user with password hash", async () => {
  const u = await getUserByUsername(t.db, "admin");
  expect(u).toMatchObject({ id: adminId, username: "admin", password: "hash-value" });
});

test("getUserByUsername returns null for an unknown username", async () => {
  expect(await getUserByUsername(t.db, "nobody")).toBe(null);
});

test("getUserById returns the user without password", async () => {
  const u = await getUserById(t.db, adminId);
  expect(u).toEqual({ id: adminId, username: "admin" });
});

test("getUserById returns null for an unknown id", async () => {
  expect(
    await getUserById(t.db, "00000000-0000-0000-0000-000000000000"),
  ).toBe(null);
});

test("resolveApikey resolves the owning user and bumps last_used", async () => {
  const { id } = await createApikey(t.db, adminId, "test", "secret-key");

  const u = await resolveApikey(t.db, "secret-key");
  expect(u).toEqual({ id: adminId, username: "admin" });

  const [row] = await t.pool.query(
    "select last_used from apikey where id = $1",
    [id],
  ).then((r) => r.rows);
  expect(row.last_used).not.toBe(null);
});

test("resolveApikey returns null for an unknown key", async () => {
  expect(await resolveApikey(t.db, "no-such-key")).toBe(null);
});

test("resolveApikey does not accept the stored hash as a key", async () => {
  await createApikey(t.db, adminId, "hash-as-key", "another-secret-key");
  expect(await resolveApikey(t.db, hashApikey("another-secret-key"))).toBe(null);
});

test("updatePassword replaces the stored hash", async () => {
  await updatePassword(t.db, adminId, "new-hash");
  const u = await getUserByUsername(t.db, "admin");
  expect(u!.password).toBe("new-hash");
  // Restore original hash to avoid test order dependencies
  await updatePassword(t.db, adminId, "hash-value");
});
