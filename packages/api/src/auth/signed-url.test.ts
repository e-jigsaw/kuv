import { expect, test } from "vitest";
import { signImageUrl, verifyImageSignature } from "./signed-url";

const SECRET = "test-secret";
const base = { id: "abc", ext: "png", variant: "master" as const, exp: 1000 };
const input = () => ({ ...base, exp: "1000", sig: signImageUrl(base, SECRET) });

test("期限前は有効、exp ちょうどから無効", () => {
  expect(verifyImageSignature(input(), SECRET, 999)).toBe(true);
  expect(verifyImageSignature(input(), SECRET, 1000)).toBe(false);
});

test.each([
  { id: "abd" },
  { ext: "webp" },
  { variant: "original" as const },
  { exp: "1001" },
  { sig: "x" },
  { sig: "A".repeat(43) },
  { sig: "あ".repeat(43) },
  { sig: undefined },
  { exp: undefined },
])("改ざん・欠落は無効: %o", (over) => {
  expect(verifyImageSignature({ ...input(), ...over }, SECRET, 999)).toBe(false);
});

test.each(["", "-1", "1000.0", "1e3", " 1000", "9".repeat(400)])(
  "不正な exp は無効: %s",
  (exp) => {
    expect(verifyImageSignature({ ...input(), exp }, SECRET, 0)).toBe(false);
  },
);

test("鍵が違えば無効で、sig は base64url", () => {
  expect(verifyImageSignature(input(), "other", 999)).toBe(false);
  expect(input().sig).toMatch(/^[A-Za-z0-9_-]{43}$/);
});
