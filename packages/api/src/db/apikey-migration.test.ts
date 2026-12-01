import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { apikeyPrefix, hashApikey } from "../auth/apikey";
import { createDb, type Db } from "../db";
import { readMigrations, seedAdmin } from "../test/db";
import { createApikey, deleteApikey, listApikeys } from "./apikey-queries";
import { resolveApikey } from "./queries";

// 前のコード (0eae52b) の Drizzle が出していた SQL
const OLD_INSERT = `insert into "apikey" ("id", "key", "user_id", "name", "created", "last_used") values (default, $1, $2, $3, default, default) returning "id", "name", "key", "created", "last_used"`;
const OLD_LIST = `select "id", "name", "key", "created", "last_used" from "apikey" where "apikey"."user_id" = $1 order by "apikey"."created" desc`;
const OLD_RESOLVE = `select "user"."id", "user"."username", "apikey"."id" from "apikey" inner join "user" on "apikey"."user_id" = "user"."id" where "apikey"."key" = $1 limit $2`;

const BEFORE_A = "beforeAAAAAAAAAAAAAAAAAAAAAAAAAA";
const BEFORE_B = "beforeBBBBBBBBBBBBBBBBBBBBBBBBBB";
const BETWEEN = "betweenCCCCCCCCCCCCCCCCCCCCCCCCC";
const NEW_KEY = "newcodeDDDDDDDDDDDDDDDDDDDDDDDDD";

const NOT_NULL_VIOLATION = "23502";
const UNIQUE_VIOLATION = "23505";

let container: StartedPostgreSqlContainer;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:17-alpine").start();
});

afterAll(async () => {
  await container.stop();
});

interface MigrationDb {
  db: Db;
  pool: pg.Pool;
  adminId: string;
  // 本番と同じ psql で、1 ファイルを 1 トランザクションで適用する
  apply: (number: string) => Promise<{ exitCode: number; output: string }>;
}

// 空の DB を作り、0002 まで適用して管理者を入れる
async function startAt0002(name: string): Promise<MigrationDb> {
  const root = new pg.Client({ connectionString: container.getConnectionUri() });
  await root.connect();
  await root.query(`create database ${name}`);
  await root.end();

  const uri = new URL(container.getConnectionUri());
  uri.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: uri.toString() });

  const apply = async (number: string) => {
    const migration = readMigrations().find((m) => m.file.startsWith(`${number}_`));
    if (!migration) throw new Error(`migration ${number} not found`);
    const target = `/tmp/${name}_${migration.file}`;
    await container.copyContentToContainer([{ content: migration.sql, target }]);
    const { exitCode, output } = await container.exec([
      "psql", "-X", "-1", "-v", "ON_ERROR_STOP=1",
      "-U", container.getUsername(), "-d", name, "-f", target,
    ]);
    return { exitCode, output };
  };

  for (const number of ["0000", "0001", "0002"]) {
    const { exitCode, output } = await apply(number);
    expect(exitCode, output).toBe(0);
  }
  const db = createDb(pool);
  const adminId = await seedAdmin(db, "admin", "hash");
  return { db, pool, adminId, apply };
}

async function applyOk(m: MigrationDb, number: string): Promise<void> {
  const { exitCode, output } = await m.apply(number);
  expect(exitCode, output).toBe(0);
}

async function oldInsert(m: MigrationDb, key: string, name: string): Promise<string> {
  const { rows } = await m.pool.query(OLD_INSERT, [key, m.adminId, name]);
  expect(rows[0]).toMatchObject({ name, key });
  return rows[0].id;
}

// 列名 → NULL 可かどうか
async function columns(m: MigrationDb): Promise<Record<string, boolean>> {
  const { rows } = await m.pool.query(
    "select column_name, is_nullable from information_schema.columns where table_name = 'apikey'",
  );
  return Object.fromEntries(rows.map((r) => [r.column_name, r.is_nullable === "YES"]));
}

describe("0003 then 0004", () => {
  let m: MigrationDb;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    m = await startAt0002("rollout");
    ids[BEFORE_A] = await oldInsert(m, BEFORE_A, "before-a");
    ids[BEFORE_B] = await oldInsert(m, BEFORE_B, "before-b");
  });

  afterAll(async () => {
    await m.pool.end();
  });

  test("0003 fills hash and prefix of existing keys and keeps the plaintext", async () => {
    await applyOk(m, "0003");

    const { rows } = await m.pool.query(
      "select id, key, key_hash, key_prefix from apikey order by name",
    );
    expect(rows).toEqual(
      [BEFORE_A, BEFORE_B].map((key) => ({
        id: ids[key],
        key,
        key_hash: hashApikey(key),
        key_prefix: apikeyPrefix(key),
      })),
    );
  });

  test("the previous code's SQL still works after 0003", async () => {
    ids[BETWEEN] = await oldInsert(m, BETWEEN, "between");

    for (const key of [BEFORE_A, BEFORE_B, BETWEEN]) {
      const { rows } = await m.pool.query({
        text: OLD_RESOLVE,
        values: [key, 1],
        rowMode: "array",
      });
      expect(rows).toEqual([[m.adminId, "admin", ids[key]]]);
    }
    const { rows } = await m.pool.query(OLD_LIST, [m.adminId]);
    expect(rows.map((r) => r.key)).toEqual([BETWEEN, BEFORE_B, BEFORE_A]);
  });

  test("the new code works after 0003 alone", async () => {
    const admin = { id: m.adminId, username: "admin" };
    for (const key of [BEFORE_A, BEFORE_B]) {
      expect(await resolveApikey(m.db, key)).toEqual(admin);
    }

    const created = await createApikey(m.db, m.adminId, "new-code", NEW_KEY);
    ids[NEW_KEY] = created.id;
    expect(await resolveApikey(m.db, NEW_KEY)).toEqual(admin);
    expect((await listApikeys(m.db, m.adminId)).map((k) => k.id)).toEqual(
      [NEW_KEY, BETWEEN, BEFORE_B, BEFORE_A].map((key) => ids[key]),
    );

    const doomed = await createApikey(m.db, m.adminId, "doomed", "doomed-key");
    expect(await deleteApikey(m.db, doomed.id, m.adminId)).toBe(true);
    expect(await resolveApikey(m.db, "doomed-key")).toBe(null);
  });

  test("key_hash is unique after 0003", async () => {
    await expect(
      createApikey(m.db, m.adminId, "duplicate", BEFORE_A),
    ).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "apikey_key_hash_unique",
    });
  });

  test("0004 converts keys made after 0003 and drops the plaintext", async () => {
    await applyOk(m, "0004");

    expect(await columns(m)).not.toHaveProperty("key");
    const { rows } = await m.pool.query(
      "select id, name, key_hash, key_prefix from apikey order by created",
    );
    expect(rows).toEqual(
      [
        [BEFORE_A, "before-a"],
        [BEFORE_B, "before-b"],
        [BETWEEN, "between"],
        [NEW_KEY, "new-code"],
      ].map(([key, name]) => ({
        id: ids[key!],
        name,
        key_hash: hashApikey(key!),
        key_prefix: apikeyPrefix(key!),
      })),
    );
    for (const key of [BEFORE_A, BEFORE_B, BETWEEN, NEW_KEY]) {
      expect(await resolveApikey(m.db, key)).toEqual({ id: m.adminId, username: "admin" });
    }
  });

  test("key_hash and key_prefix are required and key_hash stays unique after 0004", async () => {
    const insert = (hash: string | null, prefix: string | null) =>
      m.pool.query(
        "insert into apikey (user_id, name, key_hash, key_prefix) values ($1, 'x', $2, $3)",
        [m.adminId, hash, prefix],
      );
    await expect(insert(null, "prefix")).rejects.toMatchObject({
      code: NOT_NULL_VIOLATION,
      column: "key_hash",
    });
    await expect(insert("some-hash", null)).rejects.toMatchObject({
      code: NOT_NULL_VIOLATION,
      column: "key_prefix",
    });
    await expect(insert(hashApikey(BETWEEN), "prefix")).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "apikey_key_hash_unique",
    });
  });
});

test("0004 also converts rows missing only the hash or only the prefix", async () => {
  const m = await startAt0002("partial");
  try {
    await applyOk(m, "0003");
    const noHash = await oldInsert(m, BEFORE_A, "no-hash");
    const noPrefix = await oldInsert(m, BEFORE_B, "no-prefix");
    await m.pool.query("update apikey set key_prefix = $1 where id = $2", [
      apikeyPrefix(BEFORE_A),
      noHash,
    ]);
    await m.pool.query("update apikey set key_hash = $1 where id = $2", [
      hashApikey(BEFORE_B),
      noPrefix,
    ]);

    await applyOk(m, "0004");
    const { rows } = await m.pool.query(
      "select id, key_hash, key_prefix from apikey order by name",
    );
    expect(rows).toEqual([
      { id: noHash, key_hash: hashApikey(BEFORE_A), key_prefix: apikeyPrefix(BEFORE_A) },
      { id: noPrefix, key_hash: hashApikey(BEFORE_B), key_prefix: apikeyPrefix(BEFORE_B) },
    ]);
  } finally {
    await m.pool.end();
  }
});

test("0004 fails and rolls back when a row cannot be converted", async () => {
  const m = await startAt0002("unconvertible");
  try {
    await oldInsert(m, BEFORE_A, "before-a");
    await applyOk(m, "0003");
    await oldInsert(m, BETWEEN, "between");
    await m.pool.query("insert into apikey (user_id, name) values ($1, 'broken')", [m.adminId]);

    const snapshot = async () => ({
      columns: await columns(m),
      rows: (await m.pool.query("select * from apikey order by name")).rows,
    });
    const before = await snapshot();
    expect(before.columns).toMatchObject({ key: true, key_hash: true, key_prefix: true });

    const { exitCode, output } = await m.apply("0004");
    expect(exitCode).not.toBe(0);
    expect(output).toContain('column "key_hash" of relation "apikey" contains null values');
    // エラーメッセージに key が出ると、適用した人の端末やログに残る
    expect(output).not.toContain(BEFORE_A);
    expect(output).not.toContain(BETWEEN);

    const after = await snapshot();
    expect(after).toEqual(before);
    expect(after.rows.map((r) => r.key)).toEqual([BEFORE_A, BETWEEN, null]);
    // 平文の UNIQUE も残っている
    await expect(m.pool.query(OLD_INSERT, [BEFORE_A, m.adminId, "dup"])).rejects.toMatchObject({
      code: UNIQUE_VIOLATION,
      constraint: "apikey_key_unique",
    });
  } finally {
    await m.pool.end();
  }
});
