// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import type { CandidateDetail, CandidateRow, CrawlSummary, IntakePreview, ModelConfig } from "@/api/types";
import { ResumeCrawl } from "./crawls";
import { FindPage } from "./find";
import { findSearch } from "./find-search";
import { queryClient, refresh } from "@/query-client";

// What the candidates' list shows, 50 to a page: by default one candidate named after the keyword.
// The list for `slow.keyword`, on `slow.page` if given, waits for `slow.release`, and `slow.served`
// says it has come. A rejection takes effect at once, then waits for `rejecting` before it returns.
const remote = vi.hoisted(
  (): {
    list: (keyword: string) => CandidateRow[];
    total: number | null;
    ids: number[];
    rejected: number[][];
    rejecting: Promise<void> | null;
    slow: { keyword: string; page?: number; served: boolean; until?: Promise<void>; release?: () => void } | null;
  } => ({
    list: (keyword) => [candidate(keyword.length, `候选${keyword}`)],
    total: null,
    ids: [],
    rejected: [],
    rejecting: null,
    slow: null,
  }),
);
vi.mock("@/api/call", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/call")>()),
  call: async (op: string, input: { keyword?: string; id?: number; ids?: number[]; page?: number }) => {
    if (op === "listCandidates") {
      // As the list is when asked for, however late it comes.
      const all = remote.list(input.keyword ?? "");
      const { slow } = remote;
      if (slow && slow.keyword === (input.keyword ?? "") && (slow.page ?? input.page) === input.page) {
        slow.until ??= new Promise((resolve) => (slow.release = resolve));
        await slow.until;
        slow.served = true;
      }
      const start = ((input.page ?? 1) - 1) * 50;
      const candidates = all.slice(start, start + 50);
      const n = all.length;
      return {
        candidates,
        total: remote.total ?? n,
        counts: { all: n, new: n, supplement: 0, maybe: 0, missingEmail: n },
      };
    }
    if (op === "listCandidateIds") return remote.ids;
    if (op === "getCandidate") return detail(input.id ?? 0);
    if (op === "previewCandidates") return preview;
    if (op === "rejectCandidates") {
      remote.rejected.push(input.ids ?? []);
      await remote.rejecting;
      return input.ids?.length;
    }
    if (op === "listModelConfigs") return [model];
    // The rest of the page, which these tests do not look at.
    return [];
  },
}));

beforeEach(() => {
  remote.list = (keyword) => [candidate(keyword.length, `候选${keyword}`)];
  remote.total = null;
  remote.ids = [];
  remote.rejected = [];
  remote.rejecting = null;
  remote.slow = null;
});

// The only model, which 智能整理 follows as the default, not agreed to yet.
const model: ModelConfig = {
  id: 1,
  name: null,
  model: "fixture",
  provider: "custom",
  baseUrl: "http://provider.example/v1",
  region: null,
  currency: "cny",
  prices: { input: null, cache: null, output: null },
  offPeak: { input: null, cache: null, output: null },
  rate: null,
  agreed: false,
  needsApiKey: false,
  isDefault: true,
  features: [],
};

function candidate(id: number, name: string): CandidateRow {
  return {
    id,
    crawlId: null,
    name,
    emails: [],
    affiliation: null,
    research: null,
    sourceUrl: null,
    review: "pending",
    mentorId: null,
    category: "new",
    issue: null,
    recognized: [],
    enrich: "none",
    enrichChanges: [],
    enrichError: null,
  };
}

const NAMES: Record<number, string> = { 1: "候选甲", 2: "候选乙" };
function detail(id: number): CandidateDetail {
  return {
    id,
    crawlId: null,
    review: "pending",
    mentorId: null,
    fields: {
      name: NAMES[id] ?? `候选${id}`,
      aliases: [],
      emails: [],
      affiliations: [],
      homepages: [],
      research: null,
    },
    papers: [],
    sourceUrl: null,
    note: null,
    enrich: "none",
    enrichChanges: [],
    enrichError: null,
    evidence: [],
    recognized: [],
  };
}

const preview: IntakePreview = {
  created: 1,
  supplemented: 0,
  updated: 0,
  unchanged: 0,
  combined: 0,
  differences: [],
  additions: [],
  maybeSame: [],
  trashed: [],
  errors: [],
};

// The app registers its own routes, so this one is reached by address rather than by typed route.
const root = createRootRoute();
const routeTree = root.addChildren([
  createRoute({ getParentRoute: () => root, path: "/find", validateSearch: findSearch, component: FindPage }),
  createRoute({ getParentRoute: () => root, path: "/mentors", component: () => <p>导师</p> }),
]);

function routerAt(address: string) {
  return createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [address] }) });
}

/** Shows 找导师 at `address`, gives it to `test`, and clears it all away after. */
async function page(
  address: string,
  test: (container: HTMLElement, router: ReturnType<typeof routerAt>) => Promise<void>,
) {
  const router = routerAt(address);
  const container = document.createElement("div");
  document.body.append(container);
  const view = createRoot(container);
  try {
    await act(async () =>
      view.render(
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      ),
    );
    await test(container, router);
  } finally {
    await act(async () => view.unmount());
    queryClient.clear();
    container.remove();
  }
}

// While sinking away the bar still reads as it did, so what counts is whether it is on show.
const bar = (container: HTMLElement) =>
  [...container.querySelectorAll("span")].find((s) => s.textContent.startsWith("已选"));

it("drops the ticks of another search when going back to the one before", async () => {
  await page("/find?keyword=A", async (container, router) => {
    const tick = (name: string) => container.querySelector<HTMLElement>(`[aria-label="选择${name}"]`);
    await vi.waitFor(() => expect(tick("候选A")).not.toBeNull());
    await act(async () => router.navigate({ to: "/find", search: findSearch({ keyword: "BB" }) }));
    await vi.waitFor(() => expect(tick("候选BB")).not.toBeNull());
    // As a user does, on the row's label around the box.
    await act(async () => tick("候选BB")?.closest("label")?.click());
    await vi.waitFor(() => expect(bar(container)?.closest("[inert]")).toBeNull());
    await act(async () => router.history.back());
    await vi.waitFor(() => expect(tick("候选A")).not.toBeNull());
    expect(bar(container)?.closest("[inert]")).not.toBeNull();
  });
});

it("keeps the lines and counts on show while another search loads, without ticking the old lines", async () => {
  remote.ids = [9];
  await page("/find?keyword=A", async (container, router) => {
    const tick = (name: string) => container.querySelector<HTMLElement>(`[aria-label="选择${name}"]`);
    const counts = () => container.querySelector('[aria-label="候选分类"]')?.textContent;
    await vi.waitFor(() => expect(tick("候选A")).not.toBeNull());
    const before = counts();
    const slow: NonNullable<typeof remote.slow> = { keyword: "BB", served: false };
    remote.slow = slow;
    await act(async () => router.navigate({ to: "/find", search: findSearch({ keyword: "BB" }) }));
    await vi.waitFor(() => expect(slow.release).toBeDefined());
    expect(counts()).toBe(before);
    await act(async () => tick("候选A")?.closest("label")?.click());
    // Nor every one the new search finds, which are not on show yet.
    const all = [...container.querySelectorAll("label")].find((l) => l.textContent.startsWith("全选筛出的"));
    await act(async () => all?.click());
    expect(bar(container)?.closest("[inert]")).not.toBeNull();
    await act(async () => slow.release?.());
    await vi.waitFor(() => expect(tick("候选BB")).not.toBeNull());
    expect(tick("候选A")).toBeNull();
  });
});

it("ticks every candidate the filter finds, on the pages not shown too", async () => {
  remote.list = () => [candidate(1, "候选甲")];
  remote.total = 3;
  remote.ids = [1, 2, 3];
  await page("/find", async (container) => {
    const all = () => [...container.querySelectorAll("label")].find((l) => l.textContent === "全选筛出的 3 位");
    await vi.waitFor(() => expect(all()).toBeDefined());
    await act(async () => all()?.click());
    await vi.waitFor(() => expect(bar(container)?.textContent).toBe("已选 3 位"));
    expect(bar(container)?.closest("[inert]")).toBeNull();
  });
});

it("goes on to the next candidate once the one on show is rejected", async () => {
  remote.list = () =>
    [candidate(1, "候选甲"), candidate(2, "候选乙")].filter((c) => !remote.rejected.flat().includes(c.id));
  await page("/find", async (container) => {
    const name = () => container.querySelector("h2")?.textContent;
    const reject = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "拒绝");
    await vi.waitFor(() => expect(name()).toBe("候选甲"));
    await vi.waitFor(() => expect(reject()?.disabled).toBe(false));
    await act(async () => reject()?.click());
    await vi.waitFor(() => expect(name()).toBe("候选乙"));
    expect(remote.rejected).toEqual([[1]]);
  });
});

it("goes on across a page's end as the one on show is rejected", async () => {
  // 52 candidates: 50 on page 1, two on page 2.
  remote.list = () =>
    Array.from({ length: 52 }, (_, i) => candidate(i + 1, `候选${i + 1}`)).filter(
      (c) => !remote.rejected.flat().includes(c.id),
    );
  await page("/find?candidate=50", async (container, router) => {
    const name = () => container.querySelector("h2")?.textContent;
    const button = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "拒绝");
    const reject = async () => {
      await vi.waitFor(() => expect(button()?.disabled).toBe(false));
      await act(async () => button()?.click());
    };
    await vi.waitFor(() => expect(name()).toBe("候选50"));
    await reject();
    // The one after has moved up from page 2 into its place.
    await vi.waitFor(() => expect(name()).toBe("候选51"));
    expect(router.state.location.search).toMatchObject({ page: 1, candidate: 51 });
    // The last one alone on page 2: once it is gone, the one before it, at the end of page 1.
    await act(async () => router.navigate({ to: "/find", search: findSearch({ page: 2, candidate: 52 }) }));
    await vi.waitFor(() => expect(name()).toBe("候选52"));
    await reject();
    await vi.waitFor(() => expect(router.state.location.search).toMatchObject({ page: 1, candidate: 51 }));
    expect(name()).toBe("候选51");
  });
});

it("goes on to the one after where the rejected one was, though the list was read again meanwhile", async () => {
  remote.list = () =>
    [1, 2, 3, 4].map((id) => candidate(id, `候选${id}`)).filter((c) => !remote.rejected.flat().includes(c.id));
  await page("/find?candidate=2", async (container, router) => {
    const name = () => container.querySelector("h2")?.textContent;
    const reject = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "拒绝");
    await vi.waitFor(() => expect(reject()?.disabled).toBe(false));
    const gate: { release?: () => void } = {};
    remote.rejecting = new Promise((resolve) => (gate.release = resolve));
    await act(async () => reject()?.click());
    await vi.waitFor(() => expect(remote.rejected).toEqual([[2]]));
    // As every few seconds: the list without the one being rejected.
    await act(() => queryClient.refetchQueries({ queryKey: ["listCandidates"] }));
    await vi.waitFor(() => expect(container.querySelector('[aria-label="选择候选2"]')).toBeNull());
    await act(async () => gate.release?.());
    await vi.waitFor(() => expect(name()).toBe("候选3"));
    expect(router.state.location.search).toMatchObject({ candidate: 3 });
  });
});

it("goes on by the list as the review left it, not as one read since before gives it", async () => {
  remote.list = () =>
    [candidate(1, "候选甲"), candidate(2, "候选乙")].filter((c) => !remote.rejected.flat().includes(c.id));
  await page("/find?candidate=1", async (container, router) => {
    const name = () => container.querySelector("h2")?.textContent;
    const reject = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "拒绝");
    await vi.waitFor(() => expect(reject()?.disabled).toBe(false));
    // Work in the background has the list read again.
    const slow: NonNullable<typeof remote.slow> = { keyword: "", served: false };
    remote.slow = slow;
    void refresh();
    await vi.waitFor(() => expect(slow.release).toBeDefined());
    remote.slow = null;
    await act(async () => reject()?.click());
    await vi.waitFor(() => expect(remote.rejected).toEqual([[1]]));
    await act(async () => slow.release?.());
    await vi.waitFor(() => expect(name()).toBe("候选乙"));
    expect(router.state.location.search).toMatchObject({ candidate: 2 });
  });
});

it("moves on to the next page once, however often J is pressed while it is on its way", async () => {
  remote.list = () => Array.from({ length: 52 }, (_, i) => candidate(i + 1, `候选${i + 1}`));
  await page("/find?candidate=50", async (container, router) => {
    const name = () => container.querySelector("h2")?.textContent;
    await vi.waitFor(() => expect(name()).toBe("候选50"));
    const slow: NonNullable<typeof remote.slow> = { keyword: "", page: 2, served: false };
    remote.slow = slow;
    for (let pressed = 0; pressed < 2; pressed++)
      await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true })));
    await vi.waitFor(() => expect(slow.release).toBeDefined());
    await act(async () => slow.release?.());
    await vi.waitFor(() => expect(name()).toBe("候选51"));
    expect(router.state.location.search).toMatchObject({ page: 2, candidate: 51 });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});

it("stays on another search turned to while the list after a review was on its way", async () => {
  remote.list = (keyword) =>
    [candidate(1, "候选甲"), candidate(2, "候选乙"), candidate(3, "候选3")].filter(
      (c) => c.name.includes(keyword) && !remote.rejected.flat().includes(c.id),
    );
  await page("/find?candidate=1", async (container, router) => {
    const name = () => container.querySelector("h2")?.textContent;
    const reject = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "拒绝");
    await vi.waitFor(() => expect(name()).toBe("候选甲"));
    await vi.waitFor(() => expect(reject()?.disabled).toBe(false));
    const slow: NonNullable<typeof remote.slow> = { keyword: "", served: false };
    remote.slow = slow;
    await act(async () => reject()?.click());
    await vi.waitFor(() => expect(slow.release).toBeDefined());
    await act(async () => router.navigate({ to: "/find", search: findSearch({ keyword: "3" }) }));
    await vi.waitFor(() => expect(name()).toBe("候选3"));
    await act(async () => slow.release?.());
    await vi.waitFor(() => expect(slow.served).toBe(true));
    // Whatever came of the list once it was in.
    await act(() => new Promise((resolve) => setTimeout(resolve)));
    expect(router.state.location.search).toMatchObject({ keyword: "3", candidate: 3 });
    expect(name()).toBe("候选3");
  });
});

it("stays on the page left for while the list after a review was on its way", async () => {
  remote.list = () =>
    [candidate(1, "候选甲"), candidate(2, "候选乙")].filter((c) => !remote.rejected.flat().includes(c.id));
  await page("/find?candidate=1", async (container, router) => {
    const reject = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "拒绝");
    await vi.waitFor(() => expect(reject()?.disabled).toBe(false));
    const slow: NonNullable<typeof remote.slow> = { keyword: "", served: false };
    remote.slow = slow;
    await act(async () => reject()?.click());
    await vi.waitFor(() => expect(slow.release).toBeDefined());
    await act(async () => router.navigate({ to: "/mentors" }));
    await act(async () => slow.release?.());
    await vi.waitFor(() => expect(slow.served).toBe(true));
    await act(() => new Promise((resolve) => setTimeout(resolve)));
    expect(router.state.location.pathname).toBe("/mentors");
  });
});

it("goes back a page to the one before once the last one alone on a page is reviewed", async () => {
  // 51 candidates: the last alone on page 2.
  remote.list = () =>
    Array.from({ length: 51 }, (_, i) => candidate(i + 1, `候选${i + 1}`)).filter(
      (c) => !remote.rejected.flat().includes(c.id),
    );
  await page("/find?page=2&candidate=51", async (container, router) => {
    const name = () => container.querySelector("h2")?.textContent;
    const reject = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "拒绝");
    await vi.waitFor(() => expect(name()).toBe("候选51"));
    await vi.waitFor(() => expect(reject()?.disabled).toBe(false));
    // The page before comes late, after the list on show has found its page gone.
    const slow: NonNullable<typeof remote.slow> = { keyword: "", page: 1, served: false };
    remote.slow = slow;
    await act(async () => reject()?.click());
    await vi.waitFor(() => expect(slow.release).toBeDefined());
    await act(() => new Promise((resolve) => setTimeout(resolve)));
    await act(async () => slow.release?.());
    await vi.waitFor(() => expect(router.state.location.search).toMatchObject({ page: 1, candidate: 50 }));
    await vi.waitFor(() => expect(name()).toBe("候选50"));
  });
});

function paused(remaining: number): CrawlSummary {
  return {
    id: 3,
    kind: "site",
    url: "https://school.example.edu/",
    university: null,
    school: null,
    modelConfigId: 1,
    state: "paused",
    error: null,
    createdAt: 1,
    finishedAt: null,
    pages: 2,
    remaining,
    enrichRemaining: 0,
    modelIds: remaining > 0 ? [1] : [],
    retryModelIds: [1],
    profiles: 0,
    profilesDone: 0,
    candidates: 1,
    withEmail: 0,
    pending: 1,
    failed: 1,
    retryable: 1,
    tokens: null,
    stage: "paused",
  };
}

it("goes on with a paused crawl at once when no page is left to read", async () => {
  const resumed: number[] = [];
  const container = document.createElement("div");
  document.body.append(container);
  const view = createRoot(container);
  const render = (remaining: number) =>
    act(async () =>
      view.render(
        <QueryClientProvider client={queryClient}>
          <ResumeCrawl crawl={paused(remaining)} disabled={false} onResume={() => resumed.push(remaining)} />
        </QueryClientProvider>,
      ),
    );
  const button = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "继续");
  try {
    // Rejecting the candidates whose pages were left to read leaves nothing for a model to read.
    await render(0);
    await act(async () => button()?.click());
    expect(resumed).toEqual([0]);
    await render(1);
    await vi.waitFor(() => expect(button()?.disabled).toBe(false));
    await act(async () => button()?.click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("同意并继续"));
    expect(resumed).toEqual([0]);
  } finally {
    await act(async () => view.unmount());
    queryClient.clear();
    container.remove();
  }
});
