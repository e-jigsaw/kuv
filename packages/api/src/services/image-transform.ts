import { createHash } from "node:crypto";
import type { SupportedMime } from "@kuv/shared";

export interface ImageTransform {
  w?: 320 | 640 | 960;
  fit?: "square";
  q?: 50 | 75 | 90;
}

export interface TransformQuery {
  w?: string;
  fit?: string;
  q?: string;
}

// 許可する値。クエリ文字列と完全一致で照合する（数値に直してから比べない）
const WIDTHS = { "320": 320, "640": 640, "960": 960 } as const;
const QUALITIES = { "50": 50, "75": 75, "90": 90 } as const;

// Object.prototype の継承キー（constructor など）を拾わないよう own property だけ見る
function lookup<T extends Record<string, number>>(
  table: T,
  value: string,
): T[keyof T] | undefined {
  return Object.hasOwn(table, value) ? (table[value] as T[keyof T]) : undefined;
}

// どれか 1 つでも指定があれば true（空文字も指定ありとみなす）
export function hasTransform(query: TransformQuery): boolean {
  return (
    query.w !== undefined || query.fit !== undefined || query.q !== undefined
  );
}

// 不正な値なら null。何も指定が無ければ {}
export function parseTransform(query: TransformQuery): ImageTransform | null {
  const transform: ImageTransform = {};
  if (query.w !== undefined) {
    const w = lookup(WIDTHS, query.w);
    if (w === undefined) return null;
    transform.w = w;
  }
  if (query.fit !== undefined) {
    // 正方形は幅の指定とセットでだけ使える
    if (query.fit !== "square" || transform.w === undefined) return null;
    transform.fit = "square";
  }
  if (query.q !== undefined) {
    const q = lookup(QUALITIES, query.q);
    if (q === undefined) return null;
    transform.q = q;
  }
  return transform;
}

// quality を指定できるのは JPEG / WebP / AVIF だけ
export function supportsQuality(mime: SupportedMime): boolean {
  return mime === "image/jpeg" || mime === "image/webp" || mime === "image/avif";
}

// derivative の cache key。指定が無ければ従来どおり sha256(mime)
export function derivativeKey(
  mime: SupportedMime,
  transform?: ImageTransform,
): string {
  const { w, fit, q } = transform ?? {};
  const input =
    w === undefined && fit === undefined && q === undefined
      ? mime
      : JSON.stringify([mime, w ?? null, fit ?? null, q ?? null]);
  return createHash("sha256").update(input).digest("hex");
}
