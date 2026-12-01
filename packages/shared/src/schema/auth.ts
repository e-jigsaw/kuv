import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

// 管理者ユーザー（単一ユーザー運用だがテーブルで保持）
export const user = pgTable("user", {
  id: uuid("id").primaryKey().defaultRandom(),
  username: text("username").notNull().unique(),
  password: text("password").notNull(), // bcrypt hash
});

// ShareX 等で使う API キー
export const apikey = pgTable("apikey", {
  id: uuid("id").primaryKey().defaultRandom(),
  keyHash: text("key_hash").notNull().unique(), // key の SHA-256（平文は保存しない）
  keyPrefix: text("key_prefix").notNull(), // key の先頭 6 文字（一覧の表示用）
  userId: uuid("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  created: timestamp("created", { withTimezone: true }).notNull().defaultNow(),
  lastUsed: timestamp("last_used", { withTimezone: true }),
});

// アプリ設定（単一行: id=1 のみ。CHECK で単一行を強制）
export const settings = pgTable(
  "settings",
  {
    id: smallint("id").primaryKey().default(1),
    keepOriginal: boolean("keep_original").notNull().default(false),
  },
  (t) => [check("settings_single_row", sql`${t.id} = 1`)],
);
