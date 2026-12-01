import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import {
  derivativeKey,
  hasTransform,
  parseTransform,
  supportsQuality,
} from "./image-transform";

test("hasTransform is false only when every parameter is undefined", () => {
  expect(hasTransform({})).toBe(false);
  expect(hasTransform({ w: undefined })).toBe(false);
  expect(hasTransform({ w: "" })).toBe(true);
  expect(hasTransform({ fit: "x" })).toBe(true);
  expect(hasTransform({ q: "75" })).toBe(true);
});

test("parseTransform returns an empty transform when nothing is given", () => {
  expect(parseTransform({})).toEqual({});
});

test.each([320, 640, 960])("parseTransform accepts w=%i alone", (w) => {
  expect(parseTransform({ w: String(w) })).toEqual({ w });
});

test.each([50, 75, 90])("parseTransform accepts q=%i alone", (q) => {
  expect(parseTransform({ q: String(q) })).toEqual({ q });
});

test("parseTransform accepts w, fit and q together", () => {
  expect(parseTransform({ w: "640", fit: "square", q: "75" })).toEqual({
    w: 640,
    fit: "square",
    q: 75,
  });
});

test.each([
  ["empty w", { w: "" }],
  ["zero-padded w", { w: "0640" }],
  ["decimal w", { w: "640.0" }],
  ["w with a space", { w: " 640" }],
  ["w not allowed", { w: "641" }],
  ["inherited key as w", { w: "constructor" }],
  ["empty q", { q: "" }],
  ["q not allowed", { q: "80" }],
  ["zero-padded q", { q: "075" }],
  ["inherited key as q", { q: "toString" }],
  ["empty fit", { w: "640", fit: "" }],
  ["fit cover", { w: "640", fit: "cover" }],
  ["fit without w", { fit: "square" }],
])("parseTransform rejects %s", (_name, query) => {
  expect(parseTransform(query)).toBe(null);
});

test("supportsQuality is true for jpeg / webp / avif only", () => {
  expect(supportsQuality("image/jpeg")).toBe(true);
  expect(supportsQuality("image/webp")).toBe(true);
  expect(supportsQuality("image/avif")).toBe(true);
  expect(supportsQuality("image/png")).toBe(false);
  expect(supportsQuality("image/gif")).toBe(false);
});

test("derivativeKey is the sha256 hex of the target mime", () => {
  const expected = createHash("sha256").update("image/webp").digest("hex");
  expect(derivativeKey("image/webp")).toBe(expected);
});

test("derivativeKey without parameters equals the plain mime key", () => {
  expect(derivativeKey("image/webp", {})).toBe(derivativeKey("image/webp"));
  expect(derivativeKey("image/webp", undefined)).toBe(derivativeKey("image/webp"));
});

test("derivativeKey ignores the property order", () => {
  expect(derivativeKey("image/webp", { w: 640, q: 75 })).toBe(
    derivativeKey("image/webp", { q: 75, w: 640 }),
  );
});

test("derivativeKey differs for every distinct transform", () => {
  const keys = [
    derivativeKey("image/webp", {}),
    derivativeKey("image/webp", { w: 320 }),
    derivativeKey("image/webp", { w: 640 }),
    derivativeKey("image/webp", { w: 640, fit: "square" }),
    derivativeKey("image/webp", { w: 640, q: 75 }),
    derivativeKey("image/webp", { q: 75 }),
  ];
  expect(new Set(keys).size).toBe(keys.length);
});
