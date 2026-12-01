import { getCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { verifyAuthToken } from "../auth/jwt";
import { getUserById, resolveApikey } from "../db/queries";
import { env } from "../env";
import type { AppBindings } from "../types";

export const AUTH_COOKIE = "kuv_jwt";

// JWT cookie か apikey(ヘッダ)を解決して c.var.user と c.var.authMethod を埋める。無効ならどちらも null。
export const authMiddleware = createMiddleware<AppBindings>(async (c, next) => {
  const db = c.var.db;
  let user: AppBindings["Variables"]["user"] = null;
  let authMethod: AppBindings["Variables"]["authMethod"] = null;

  // 1) JWT cookie
  const token = getCookie(c, AUTH_COOKIE);
  if (token) {
    const payload = await verifyAuthToken(token, env.jwtSecret());
    if (payload) user = await getUserById(db, payload.uid);
    if (user) authMethod = "session";
  }

  // 2) apikey: "Authorization: Api-Key <key>" のみ。URL はログや履歴に残るので、クエリでは受け付けない
  if (!user) {
    const header = c.req.header("Authorization");
    const key = header?.startsWith("Api-Key ")
      ? header.slice("Api-Key ".length)
      : undefined;
    if (key) user = await resolveApikey(db, key);
    if (user) authMethod = "apikey";
  }

  c.set("user", user);
  c.set("authMethod", authMethod);
  await next();
});

// 認証必須ルート用ヘルパ。未認証は 401。
export const requireAuth = createMiddleware<AppBindings>(async (c, next) => {
  if (!c.var.user) {
    return c.json({ error: "unauthorized" }, 401);
  }
  await next();
});

// ログイン（cookie）必須ルート用ヘルパ。未認証は 401、API key での認証は 403。
export const requireSession = createMiddleware<AppBindings>(async (c, next) => {
  if (!c.var.user) {
    return c.json({ error: "unauthorized" }, 401);
  }
  if (c.var.authMethod !== "session") {
    return c.json({ error: "login required" }, 403);
  }
  await next();
});
