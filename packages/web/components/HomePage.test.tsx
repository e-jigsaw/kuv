import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { HomePage } from "./HomePage";

const navigateMock = vi.fn();
vi.mock("vike/client/router", () => ({ navigate: (...a: unknown[]) => navigateMock(...a) }));

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

afterEach(() => {
  cleanup();
  // stubImageState の差し替えを元に戻す
  vi.restoreAllMocks();
  fetchMock.mockReset();
  navigateMock.mockReset();
});

const image = {
  id: "img1",
  file_name: "cat.png",
  created: "2026-06-05T00:00:00Z",
  master_filetype: "image/png",
  links: { view: "/i/img1", direct: "/i/img1.png" },
};

function page(over: Partial<{ images: typeof image[]; total: number; page: number; pageSize: number }> = {}) {
  return { images: [image], total: 1, page: 1, pageSize: 24, ...over };
}

test("renders the provided images", () => {
  render(<HomePage data={page()} />);
  const img = screen.getByAltText("cat.png") as HTMLImageElement;
  expect(img.getAttribute("src")).toBe("/i/img1.webp?w=640&fit=square&q=75");
  expect(img.getAttribute("srcset")).toBe(
    "/i/img1.webp?w=320&fit=square&q=75 320w, /i/img1.webp?w=640&fit=square&q=75 640w, /i/img1.webp?w=960&fit=square&q=75 960w",
  );
  expect(img.getAttribute("sizes")).toBe(
    "(min-width: 64rem) calc((100vw - 128px) / 6), (min-width: 48rem) calc((100vw - 96px) / 4), (min-width: 40rem) calc((100vw - 80px) / 3), calc((100vw - 64px) / 2)",
  );
  expect(img.getAttribute("loading")).toBe("lazy");
});

test("shows page x / total and disables Prev on first page", () => {
  render(<HomePage data={page({ total: 50, page: 1, pageSize: 24 })} />);
  expect(screen.getByText("page 1 / 3")).toBeDefined();
  // 1 ページ目は Prev がリンクではない（span）
  const prev = screen.getByText("Prev");
  expect(prev.tagName).toBe("SPAN");
  const next = screen.getByText("Next") as HTMLAnchorElement;
  expect(next.tagName).toBe("A");
  expect(next.getAttribute("href")).toBe("/?page=2");
});

test("disables Next on the last page and links Prev", () => {
  render(<HomePage data={page({ total: 50, page: 3, pageSize: 24 })} />);
  const next = screen.getByText("Next");
  expect(next.tagName).toBe("SPAN");
  const prev = screen.getByText("Prev") as HTMLAnchorElement;
  expect(prev.getAttribute("href")).toBe("/?page=2");
});

test("uploads a selected file then navigates to page 1", async () => {
  fetchMock.mockResolvedValueOnce(
    new Response(
      JSON.stringify({ id: "img1", file_name: "cat.png", links: { view: "/i/img1", direct: "/i/img1.png" } }),
      { status: 200 },
    ),
  );

  render(<HomePage data={page({ images: [], total: 0 })} />);

  const file = new File([new Uint8Array([1])], "cat.png", { type: "image/png" });
  const input = screen.getByLabelText("Upload") as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });

  await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/?page=1"));
  const [uploadPath, uploadInit] = fetchMock.mock.calls[0]!;
  expect(uploadPath).toBe("/api/image");
  expect(uploadInit.body).toBeInstanceOf(FormData);
});

test("the upload input accepts avif", () => {
  render(<HomePage data={page()} />);
  const input = screen.getByLabelText("Upload", { selector: "input" }) as HTMLInputElement;
  expect(input.accept.split(",")).toContain("image/avif");
});

const image2 = {
  ...image,
  id: "img2",
  file_name: "dog.png",
  links: { view: "/i/img2", direct: "/i/img2.png" },
};
const image3 = {
  ...image,
  id: "img3",
  file_name: "bird.png",
  links: { view: "/i/img3", direct: "/i/img3.png" },
};

const FAILED = { complete: true, naturalWidth: 0 };
const PENDING = { complete: false, naturalWidth: 0 };
const LOADED = { complete: true, naturalWidth: 320 };

// jsdom は画像を読み込まないので、読み込み状態を alt ごとに差し替える
function stubImageState(states: Record<string, typeof FAILED>) {
  const stateOf = (img: HTMLImageElement) => {
    const state = states[img.alt];
    if (!state) throw new Error(`no image state for ${img.alt}`);
    return state;
  };
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockImplementation(function (
    this: HTMLImageElement,
  ) {
    return stateOf(this).complete;
  });
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockImplementation(function (
    this: HTMLImageElement,
  ) {
    return stateOf(this).naturalWidth;
  });
}

function expectThumbnail(img: HTMLElement, id: string) {
  expect(img.getAttribute("src")).toBe(`/i/${id}.webp?w=640&fit=square&q=75`);
  expect(img.getAttribute("srcset")).toContain(`/i/${id}.webp?w=320&fit=square&q=75 320w`);
  expect(img.hasAttribute("sizes")).toBe(true);
}

function expectFallback(img: HTMLElement, id: string) {
  expect(img.getAttribute("src")).toBe(`/i/${id}`);
  expect(img.hasAttribute("srcset")).toBe(false);
  expect(img.hasAttribute("sizes")).toBe(false);
}

test("falls back to the view link only for the image whose thumbnail errors", () => {
  render(<HomePage data={page({ images: [image, image2], total: 2 })} />);
  const img = screen.getByAltText("cat.png");
  const className = img.className;
  expectThumbnail(img, "img1");

  fireEvent.error(img);

  const after = screen.getByAltText("cat.png");
  expectFallback(after, "img1");
  expect(after.className).toBe(className);
  expect(after.getAttribute("loading")).toBe("lazy");
  expectThumbnail(screen.getByAltText("dog.png"), "img2");
});

test("does not touch the image again when the fallback also errors", () => {
  const { container } = render(<HomePage data={page()} />);
  fireEvent.error(screen.getByAltText("cat.png"));
  expectFallback(screen.getByAltText("cat.png"), "img1");

  // 同じ URL を入れ直しても再リクエストになるので、値の比較ではなく DOM の変更が無いことを見る
  const observer = new MutationObserver(() => {});
  observer.observe(container, { attributes: true, childList: true, subtree: true });
  fireEvent.error(screen.getByAltText("cat.png"));
  const changes = observer.takeRecords();
  observer.disconnect();

  expect(changes).toEqual([]);
  expectFallback(screen.getByAltText("cat.png"), "img1");
});

test("after hydration, falls back only for images that failed before it", () => {
  const ui = <HomePage data={page({ images: [image, image2, image3], total: 3 })} />;
  const container = document.createElement("div");
  container.innerHTML = renderToString(ui);
  document.body.appendChild(container);
  const serverImg = screen.getByAltText("cat.png");
  expectThumbnail(serverImg, "img1");
  // ハイドレーション前の error は React に届かない
  fireEvent.error(serverImg);
  expectThumbnail(serverImg, "img1");
  stubImageState({ "cat.png": FAILED, "dog.png": PENDING, "bird.png": LOADED });
  const consoleError = vi.spyOn(console, "error");

  render(ui, { container, hydrate: true });

  // サーバの HTML を作り直さずに引き継いでいる
  expect(screen.getByAltText("cat.png")).toBe(serverImg);
  expect(consoleError).not.toHaveBeenCalled();
  expectFallback(serverImg, "img1");
  expectThumbnail(screen.getByAltText("dog.png"), "img2");
  expectThumbnail(screen.getByAltText("bird.png"), "img3");
});

test("an image that has already failed at mount falls back", () => {
  stubImageState({ "cat.png": FAILED });
  render(<HomePage data={page()} />);
  expectFallback(screen.getByAltText("cat.png"), "img1");
});

test.each([
  ["pending", PENDING],
  ["loaded", LOADED],
])("a %s image keeps its thumbnail at mount", (_name, state) => {
  stubImageState({ "cat.png": state });
  render(<HomePage data={page()} />);
  expectThumbnail(screen.getByAltText("cat.png"), "img1");
});

test("does not carry the fallback over to another image", () => {
  const { rerender } = render(<HomePage data={page()} />);
  fireEvent.error(screen.getByAltText("cat.png"));
  expectFallback(screen.getByAltText("cat.png"), "img1");

  rerender(<HomePage data={page({ images: [image2], page: 2 })} />);

  expectThumbnail(screen.getByAltText("dog.png"), "img2");
});
