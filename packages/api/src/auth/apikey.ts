import { createHash } from "node:crypto";

// DB に保存して検索に使う SHA-256（16 進小文字）。
// key は 32 文字のランダムな英数字で総当たりできないため、salt は付けない
export function hashApikey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

// 一覧で見分けるための先頭 6 文字
export function apikeyPrefix(key: string): string {
  return key.slice(0, 6);
}
