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
import { expect, it, vi } from "vitest";
import type { DraftState, Mailbox, MentorDetail, TaskDraft, TaskSummary } from "@/api/types";
import { queryClient, refresh } from "@/query-client";
import { TaskReviewPage, taskSearch } from "./tasks";

// The letters of the task and what became of each, listed 50 to a page. The list comes once `listing`
// settles, as it was when asked for. An approval takes effect at once, then waits for `approving`
// before it returns.
const core = vi.hoisted(
  (): { letters: Map<number, DraftState>; listing: Promise<void> | null; approving: Promise<void> | null } => ({
    letters: new Map(),
    listing: null,
    approving: null,
  }),
);
vi.mock("@/components/lazy-letter-editor", () => ({ LazyLetterEditor: () => null }));
vi.mock("@/api/call", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/call")>()),
  call: async (op: string, input: { id?: number; emails?: { id: number }[]; page?: number; filter?: string }) => {
    if (op === "getTask") return task;
    if (op === "listTaskDrafts") {
      const all = [...core.letters]
        .filter(([, state]) => input.filter === "all" || state === input.filter)
        .map(([id, state]) => ({ id, mentorId: id, name: `导师${id}`, state, problems: 0 }));
      const start = ((input.page ?? 1) - 1) * 50;
      await core.listing;
      return { drafts: all.slice(start, start + 50), total: all.length };
    }
    if (op === "getTaskDraft") return draft(input.id ?? 0);
    if (op === "getMentor") return mentor(input.id ?? 0);
    if (op === "approveTaskEmails") {
      for (const { id } of input.emails ?? []) core.letters.set(id, "approved");
      await core.approving;
      return null;
    }
    if (op === "getLetterStyle")
      return { font: null, fontSizePt: 12, lineHeight: 1.5, paragraphSpacingEm: 1, firstLineIndent: false };
    if (op === "listMailboxes") return [mailbox];
    if (op.startsWith("get") || op === "checkMailDomain") return null;
    // The rest of the page, which this test does not look at.
    return [];
  },
}));

const task: TaskSummary = {
  id: 1,
  name: "春季联系",
  writer: "ai",
  kind: "first",
  state: "active",
  createdAt: 1,
  pauseReason: null,
  modelConfigId: null,
  progress: { generating: 0, review: 3, generationFailed: 0, approved: 0, cloud: 0, sent: 0, failed: 0, canceled: 0 },
  schedule: { kind: "now" },
};

const mailbox: Mailbox = {
  id: 1,
  address: "me@example.com",
  senderName: "",
  provider: "custom",
  smtp: { host: "smtp.example.com", port: 465, security: "tls" },
  imap: { host: "imap.example.com", port: 993, security: "tls" },
  dailyLimit: 50,
  minIntervalS: 60,
  receiveError: null,
  pause: null,
  needsSecret: false,
  cloudEmails: 0,
  cloudPause: null,
};

function draft(id: number): TaskDraft {
  return {
    id,
    mentorId: id,
    subject: "申请读研",
    bodyMd: "老师您好",
    attachments: [],
    state: core.letters.get(id) ?? "review",
    error: null,
    cancelReason: null,
    plannedAt: null,
    latestAt: null,
    previous: null,
    factCheck: null,
  };
}

function mentor(id: number): MentorDetail {
  return {
    id,
    name: `导师${id}`,
    mailboxId: null,
    aliases: [],
    emails: [`mentor${id}@example.edu`],
    affiliations: [],
    homepages: [],
    sourceUrl: null,
    research: null,
    papers: [],
    note: null,
    analysis: { result: null, state: null },
    contact: { status: "none" },
    tags: [],
    trashed: false,
    library: [],
  };
}

const root = createRootRoute();
const routeTree = root.addChildren([
  createRoute({
    getParentRoute: () => root,
    path: "tasks/$id",
    params: { parse: ({ id }) => ({ id: Number(id) }), stringify: ({ id }) => ({ id: String(id) }) },
    validateSearch: taskSearch,
    component: TaskReviewPage,
  }),
]);

/** Holds something back until released. */
function gate() {
  const held: { release?: () => void } = {};
  const until = new Promise<void>((resolve) => (held.release = resolve));
  return {
    until,
    release: async () => {
      await act(async () => held.release?.());
    },
  };
}

/**
 * Shows the task at `address` with `letters` waiting for review, gives it to `test` once the one on
 * show can be approved, and clears it all away after.
 */
async function page(
  address: string,
  letters: number[],
  test: (
    router: ReturnType<typeof routerAt>,
    approve: () => Promise<void>,
    press: (key: string) => Promise<void>,
  ) => Promise<void>,
) {
  core.letters = new Map(letters.map((id) => [id, "review"]));
  core.listing = null;
  core.approving = null;
  const router = routerAt(address);
  const container = document.createElement("div");
  document.body.append(container);
  const view = createRoot(container);
  const button = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "批准并查看下一封");
  const ready = () => vi.waitFor(() => expect(button()?.disabled).toBe(false));
  try {
    await act(async () =>
      view.render(
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      ),
    );
    await ready();
    await test(
      router,
      async () => {
        await ready();
        await act(async () => button()?.click());
      },
      async (key) => {
        await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
      },
    );
  } finally {
    await act(async () => view.unmount());
    queryClient.clear();
    container.remove();
  }
}

function routerAt(address: string) {
  return createRouter({ routeTree, history: createMemoryHistory({ initialEntries: [address] }) });
}

it("goes on to the next letter to review once one is approved, by the list as that left it", async () => {
  await page("/tasks/1?email=12", [11, 12, 13], async (router, approve) => {
    const shows = (email: number) => vi.waitFor(() => expect(router.state.location.search).toMatchObject({ email }));
    // Work in the background has the list read again, which comes only after the approval.
    const listing = gate();
    core.listing = listing.until;
    void refresh();
    await act(async () => {});
    core.listing = null;
    await approve();
    await vi.waitFor(() => expect(core.letters.get(12)).toBe("approved"));
    await listing.release();
    await shows(13);
    // After the last one, back to the first still waiting.
    await approve();
    await shows(11);
  });
});

it("leaves a page turned to alone when an approval from before answers late", async () => {
  const letters = Array.from({ length: 52 }, (_, i) => i + 1);
  await page("/tasks/1?filter=review&email=50", letters, async (router, approve, press) => {
    const shows = (email: number) => vi.waitFor(() => expect(router.state.location.search).toMatchObject({ email }));
    const approving = gate();
    core.approving = approving.until;
    await approve();
    await vi.waitFor(() => expect(core.letters.get(50)).toBe("approved"));
    await press("j");
    await shows(52);
    // Back on page 1, 51 has taken the place of the one approved.
    const listing = gate();
    core.listing = listing.until;
    await press("k");
    core.listing = null;
    await approving.release();
    await listing.release();
    await shows(51);
  });
});
