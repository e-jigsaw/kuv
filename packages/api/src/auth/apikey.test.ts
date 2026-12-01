import { expect, test } from "vitest";
import { apikeyPrefix, hashApikey } from "./apikey";

test("hashApikey returns the lowercase hex SHA-256", () => {
  expect(hashApikey("abc")).toBe(
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});

test("apikeyPrefix returns the first 6 characters", () => {
  expect(apikeyPrefix("ABCDEFGH")).toBe("ABCDEF");
});
