import { createHmac, timingSafeEqual } from "node:crypto";
import type { ImageVariant } from "@kuv/shared";

export const SIGNED_URL_TTL_SECONDS = 600;

export interface SignedTarget {
  id: string;
  ext: string;
  variant: ImageVariant;
  exp: number;
}

// 用途を分けるため、secret から署名専用の鍵を派生させる
function signingKey(secret: string): Buffer {
  return createHmac("sha256", secret).update("kuv-signed-url-v1").digest();
}

export function signImageUrl(target: SignedTarget, secret: string): string {
  const { id, ext, variant, exp } = target;
  return createHmac("sha256", signingKey(secret))
    .update(`${id}\n${ext}\n${variant}\n${exp}`)
    .digest("base64url");
}

export function verifyImageSignature(
  input: {
    id: string;
    ext: string;
    variant: ImageVariant;
    exp: string | undefined;
    sig: string | undefined;
  },
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): boolean {
  const { id, ext, variant, exp, sig } = input;
  if (exp === undefined || sig === undefined || !/^\d+$/.test(exp)) {
    return false;
  }
  const expNum = Number(exp);
  if (!Number.isSafeInteger(expNum) || nowSeconds >= expNum) return false;
  const expected = Buffer.from(
    signImageUrl({ id, ext, variant, exp: expNum }, secret),
  );
  const actual = Buffer.from(sig);
  // マルチバイトの sig で timingSafeEqual が例外にならないよう byte 長で比べる
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
