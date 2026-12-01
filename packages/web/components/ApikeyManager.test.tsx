import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApikeyManager } from "./ApikeyManager";

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, "clipboard");
});

const entry1 = {
  id: "k1",
  name: "sharex",
  key_prefix: "AAAABB",
  created: "2026-06-05T23:59:59.000Z",
  last_used: null,
};
const entry2 = {
  id: "k2",
  name: "new",
  key_prefix: "ZZZZYY",
  created: "2026-07-01T00:00:00.000Z",
  last_used: "2026-07-02T12:00:00.000Z",
};
const FULL1 = "ZZZZYYXXXXWWWWVVVVUUUUTTTTSSSSRR";
const FULL2 = "QQQQPPPPOOOONNNNMMMMLLLLKKKKJJJJ";
const created1 = { ...entry2, key: FULL1 };
const created2 = { ...entry2, id: "k3", name: "third", key: FULL2 };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, "clipboard", {
    value,
    configurable: true,
  });
}

const newKeyButton = () =>
  screen.getByRole("button", { name: "New key" }) as HTMLButtonElement;

async function issue(createdBody = created1, listBody = [entry2, entry1]) {
  fetchMock
    .mockResolvedValueOnce(json({ apikey: createdBody }))
    .mockResolvedValueOnce(json({ apikeys: listBody }));
  fireEvent.click(newKeyButton());
  await screen.findByText(createdBody.key);
}

test("lists keys with prefix, date and last use, without a copy button", () => {
  render(<ApikeyManager initialKeys={[entry1, entry2]} />);

  expect(screen.getByText("sharex")).toBeDefined();
  expect(screen.getByText("AAAABB…")).toBeDefined();
  expect(screen.getByText("2026-06-05")).toBeDefined();
  expect(screen.getByText("never")).toBeDefined();
  expect(screen.getByText("2026-07-02")).toBeDefined();
  expect(screen.queryByTitle("Copy key")).toBeNull();
  expect(screen.queryByRole("button", { name: "Copy" })).toBeNull();
});

test("shows the full key once after creation and refreshes the list", async () => {
  render(<ApikeyManager initialKeys={[entry1]} />);
  await issue();

  expect(screen.getByText(FULL1)).toBeDefined();
  expect(screen.getByText("This key is shown only once.")).toBeDefined();
  await waitFor(() => expect(screen.getByText("ZZZZYY…")).toBeDefined());
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/apikey");
  expect(fetchMock.mock.calls[0]![1].method).toBe("POST");
  expect(newKeyButton().disabled).toBe(true);
  // 全体の key は属性にも出さない
  expect(document.body.innerHTML.split(FULL1).length - 1).toBe(1);
});

test("Dismiss removes the key from the DOM and allows creating again", async () => {
  render(<ApikeyManager initialKeys={[entry1]} />);
  await issue();

  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(document.body.innerHTML).not.toContain(FULL1);
  expect(screen.queryByText("This key is shown only once.")).toBeNull();
  expect(newKeyButton().disabled).toBe(false);
});

test("blocks New key while the request is in flight, even for two clicks in one tick", async () => {
  const post = deferred<Response>();
  fetchMock.mockReturnValueOnce(post.promise);
  render(<ApikeyManager initialKeys={[]} />);

  const button = newKeyButton();
  act(() => {
    button.click();
    button.click();
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(newKeyButton().disabled).toBe(true);

  fetchMock.mockResolvedValueOnce(json({ apikeys: [entry2] }));
  await act(async () => {
    post.resolve(json({ apikey: created1 }));
  });
  await screen.findByText(FULL1);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test("shows an error when creation fails and allows retrying", async () => {
  fetchMock.mockResolvedValueOnce(json({ error: "x" }, 500));
  render(<ApikeyManager initialKeys={[]} />);

  fireEvent.click(newKeyButton());
  await screen.findByText("failed to issue a key");
  expect(screen.queryByText("This key is shown only once.")).toBeNull();
  expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
  expect(newKeyButton().disabled).toBe(false);

  fetchMock
    .mockResolvedValueOnce(json({ apikey: created1 }))
    .mockResolvedValueOnce(json({ apikeys: [entry2] }));
  fireEvent.click(newKeyButton());
  await screen.findByText(FULL1);
  expect(screen.queryByText("failed to issue a key")).toBeNull();
});

test("keeps the new key when reloading the list fails", async () => {
  fetchMock
    .mockResolvedValueOnce(json({ apikey: created1 }))
    .mockResolvedValueOnce(json({ error: "x" }, 500));
  render(<ApikeyManager initialKeys={[entry1]} />);

  fireEvent.click(newKeyButton());
  await screen.findByText("failed to load api keys");
  expect(screen.getByText(FULL1)).toBeDefined();
  expect(screen.getByText("This key is shown only once.")).toBeDefined();
});

test("Copy writes the full key to the clipboard and shows copied!", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  setClipboard({ writeText });
  render(<ApikeyManager initialKeys={[entry1]} />);
  await issue();

  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  await screen.findByText("copied!");
  expect(writeText).toHaveBeenCalledWith(FULL1);
  expect(screen.getByText(FULL1)).toBeDefined();
});

test.each([
  ["the write is rejected", () => ({ writeText: vi.fn().mockRejectedValue(new Error("no")) })],
  ["navigator.clipboard is missing", () => undefined],
])("shows an error and keeps the key when %s", async (_name, make) => {
  setClipboard(make());
  render(<ApikeyManager initialKeys={[entry1]} />);
  await issue();

  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  await screen.findByText("failed to copy the key");
  expect(screen.getByText(FULL1)).toBeDefined();
  expect(screen.queryByText("copied!")).toBeNull();
});

test("clears an old copy error when a new action starts", async () => {
  setClipboard(undefined);
  render(<ApikeyManager initialKeys={[entry1]} />);
  await issue();
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  await screen.findByText("failed to copy the key");

  setClipboard({ writeText: vi.fn().mockResolvedValue(undefined) });
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  await screen.findByText("copied!");
  expect(screen.queryByText("failed to copy the key")).toBeNull();
});

test("a late copy result after Dismiss does not affect the next key", async () => {
  const write = deferred<void>();
  setClipboard({ writeText: vi.fn().mockReturnValue(write.promise) });
  render(<ApikeyManager initialKeys={[entry1]} />);
  await issue();

  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await issue(created2, [entry1]);
  await act(async () => {
    write.resolve();
  });

  expect(screen.queryByText("copied!")).toBeNull();
  expect(screen.getByText(FULL2)).toBeDefined();
});

test("a late copy failure after Dismiss does not show an error for the next key", async () => {
  const write = deferred<void>();
  setClipboard({ writeText: vi.fn().mockReturnValue(write.promise) });
  render(<ApikeyManager initialKeys={[entry1]} />);
  await issue();

  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await issue(created2, [entry1]);
  await act(async () => {
    write.reject(new Error("late"));
  });

  expect(screen.queryByText("failed to copy the key")).toBeNull();
});

test("an old copied! timer does not cancel the next key's copied!", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  setClipboard({ writeText: vi.fn().mockResolvedValue(undefined) });
  render(<ApikeyManager initialKeys={[entry1]} />);

  // フェイクタイマー中は waitFor 系が進まないので、Promise を手で流す
  const flush = () => act(async () => {});
  const issueNow = async (body: typeof created1) => {
    fetchMock
      .mockResolvedValueOnce(json({ apikey: body }))
      .mockResolvedValueOnce(json({ apikeys: [entry1] }));
    fireEvent.click(newKeyButton());
    await flush();
    await flush();
  };

  await issueNow(created1);
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  await flush();
  expect(screen.getByText("copied!")).toBeDefined();
  await act(async () => {
    vi.advanceTimersByTime(1000);
  });
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await issueNow(created2);
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  await flush();
  expect(screen.getByText("copied!")).toBeDefined();

  // 古い 1500ms のタイマーが切れる時点 (新しい方は 1500ms 後)
  await act(async () => {
    vi.advanceTimersByTime(600);
  });
  expect(screen.getByText("copied!")).toBeDefined();
  await act(async () => {
    vi.advanceTimersByTime(1000);
  });
  expect(screen.queryByText("copied!")).toBeNull();
});

test("revoking the shown key removes it; revoking another keeps it; a failed revoke keeps it", async () => {
  vi.stubGlobal("confirm", vi.fn().mockReturnValue(true));
  render(<ApikeyManager initialKeys={[entry1]} />);
  await issue();
  await screen.findByText("ZZZZYY…");

  // 別の key を失敗させる
  fetchMock.mockResolvedValueOnce(json({ error: "x" }, 500));
  fireEvent.click(screen.getAllByRole("button", { name: "Revoke" })[1]!);
  await screen.findByText("failed to revoke the key");
  expect(screen.getByText(FULL1)).toBeDefined();

  // 別の key (sharex) の削除では残る
  fetchMock
    .mockResolvedValueOnce(json({ ok: true }))
    .mockResolvedValueOnce(json({ apikeys: [entry2] }));
  fireEvent.click(screen.getAllByRole("button", { name: "Revoke" })[1]!);
  await waitFor(() => expect(screen.queryByText("sharex")).toBeNull());
  expect(screen.getByText(FULL1)).toBeDefined();

  // 表示中の key 自体の削除で消える
  fetchMock
    .mockResolvedValueOnce(json({ ok: true }))
    .mockResolvedValueOnce(json({ apikeys: [] }));
  fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
  await waitFor(() => expect(document.body.innerHTML).not.toContain(FULL1));
  expect(screen.queryByText("This key is shown only once.")).toBeNull();
});

test("keeps the shown key when revoking it fails", async () => {
  vi.stubGlobal("confirm", vi.fn().mockReturnValue(true));
  render(<ApikeyManager initialKeys={[]} />);
  await issue(created1, [entry2]);
  await screen.findByText("ZZZZYY…");

  fetchMock.mockResolvedValueOnce(json({ error: "x" }, 500));
  fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
  await screen.findByText("failed to revoke the key");
  expect(screen.getByText(FULL1)).toBeDefined();
});

test("does not call the API when revoke is not confirmed", () => {
  vi.stubGlobal("confirm", vi.fn().mockReturnValue(false));
  render(<ApikeyManager initialKeys={[entry1]} />);
  fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
  expect(fetchMock).not.toHaveBeenCalled();
});

test("a late revoke of an old key does not erase the newly created key", async () => {
  vi.stubGlobal("confirm", vi.fn().mockReturnValue(true));
  setClipboard({ writeText: vi.fn().mockResolvedValue(undefined) });
  const del = deferred<Response>();
  fetchMock
    .mockResolvedValueOnce(json({ apikey: created1 })) // A の作成
    .mockResolvedValueOnce(json({ apikeys: [entry2] }))
    .mockReturnValueOnce(del.promise) // A の DELETE (保留)
    .mockResolvedValueOnce(json({ apikey: created2 })) // B の作成
    .mockResolvedValueOnce(json({ apikeys: [entry2] }))
    .mockResolvedValueOnce(json({ apikeys: [entry2] })); // DELETE 後の一覧
  render(<ApikeyManager initialKeys={[]} />);

  fireEvent.click(newKeyButton());
  await screen.findByText(FULL1);
  await screen.findByText("ZZZZYY…");
  fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  fireEvent.click(newKeyButton());
  await screen.findByText(FULL2);
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  await screen.findByText("copied!");

  await act(async () => {
    del.resolve(json({ ok: true }));
  });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(6));
  expect(screen.getByText(FULL2)).toBeDefined();
  expect(screen.getByText("This key is shown only once.")).toBeDefined();
  expect(screen.getByText("copied!")).toBeDefined();
});

test("New key is allowed again after Dismiss even while the list reload is pending", async () => {
  const list1 = deferred<Response>();
  fetchMock
    .mockResolvedValueOnce(json({ apikey: created1 }))
    .mockReturnValueOnce(list1.promise)
    .mockResolvedValueOnce(json({ apikey: created2 }))
    .mockResolvedValueOnce(json({ apikeys: [entry1] }));
  render(<ApikeyManager initialKeys={[entry1]} />);

  fireEvent.click(newKeyButton());
  await screen.findByText(FULL1);
  expect(newKeyButton().disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(newKeyButton().disabled).toBe(false);
  fireEvent.click(newKeyButton());
  await screen.findByText(FULL2);
  expect(fetchMock.mock.calls.filter((c) => c[1]?.method === "POST")).toHaveLength(2);

  await act(async () => {
    list1.resolve(json({ apikeys: [entry1] }));
  });
});

test("a failed reload while the key is shown still reports the error and keeps the key", async () => {
  const list1 = deferred<Response>();
  fetchMock
    .mockResolvedValueOnce(json({ apikey: created1 }))
    .mockReturnValueOnce(list1.promise);
  render(<ApikeyManager initialKeys={[]} />);

  fireEvent.click(newKeyButton());
  await screen.findByText(FULL1);
  await act(async () => {
    list1.resolve(json({ error: "x" }, 500));
  });
  expect(screen.getByText("failed to load api keys")).toBeDefined();
  expect(screen.getByText(FULL1)).toBeDefined();
});

test.each([
  ["succeeds", () => json({ apikeys: [entry1] })],
  ["fails", () => json({ error: "x" }, 500)],
])("a reload that finishes after a newer one is ignored when it %s", async (_n, older) => {
  vi.stubGlobal("confirm", vi.fn().mockReturnValue(true));
  const list1 = deferred<Response>();
  fetchMock
    .mockResolvedValueOnce(json({ apikey: created1 }))
    .mockReturnValueOnce(list1.promise) // 古い一覧 (保留)
    .mockResolvedValueOnce(json({ ok: true })) // sharex の DELETE
    .mockResolvedValueOnce(json({ apikeys: [entry2] })); // 新しい一覧
  render(<ApikeyManager initialKeys={[entry1]} />);

  fireEvent.click(newKeyButton());
  await screen.findByText(FULL1);
  fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
  await waitFor(() => expect(screen.queryByText("sharex")).toBeNull());
  await waitFor(() => expect(screen.getByText("new")).toBeDefined());

  await act(async () => {
    list1.resolve(older());
  });
  expect(screen.queryByText("sharex")).toBeNull();
  expect(screen.getByText("new")).toBeDefined();
  expect(screen.queryByText("failed to load api keys")).toBeNull();
  expect(screen.getByText(FULL1)).toBeDefined();
});
