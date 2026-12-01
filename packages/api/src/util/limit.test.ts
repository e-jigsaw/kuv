import { expect, test } from "vitest";
import { createLimiter } from "./limit";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test("runs at most max jobs at once, in FIFO order", async () => {
  const limit = createLimiter(2);
  const started: number[] = [];
  const gates = [0, 1, 2, 3].map(() => deferred());
  const results = [0, 1, 2, 3].map((i) =>
    limit(async () => {
      started.push(i);
      await gates[i]?.promise;
      return i;
    }),
  );
  await new Promise((r) => setTimeout(r, 10));
  expect(started).toEqual([0, 1]);
  gates[0]?.resolve();
  await new Promise((r) => setTimeout(r, 10));
  expect(started).toEqual([0, 1, 2]);
  gates[1]?.resolve();
  await new Promise((r) => setTimeout(r, 10));
  expect(started).toEqual([0, 1, 2, 3]);
  gates[2]?.resolve();
  gates[3]?.resolve();
  expect(await Promise.all(results)).toEqual([0, 1, 2, 3]);
});

test("releases the slot when a job rejects or throws synchronously", async () => {
  const limit = createLimiter(1);
  const a = limit(async () => {
    throw new Error("async");
  });
  const b = limit((() => {
    throw new Error("sync");
  }) as () => Promise<never>);
  const c = limit(async () => "ok");
  await expect(a).rejects.toThrow("async");
  await expect(b).rejects.toThrow("sync");
  expect(await c).toBe("ok");
});
