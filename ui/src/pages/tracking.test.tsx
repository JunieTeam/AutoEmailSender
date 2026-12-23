// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AccountState, PlusStatus } from "@/api/types";
import { queryClient } from "@/query-client";
import { TrackingSection } from "./tracking";

const remote = vi.hoisted(() => ({
  getAccount: vi.fn<() => Promise<AccountState>>(),
  getPlus: vi.fn<() => Promise<PlusStatus>>(),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  useNavigate: () => () => undefined,
  useRouter: () => ({}),
  useRouterState: () => false,
}));
vi.mock("@/api/call", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/call")>()),
  call: async (op: string) => {
    if (op === "getAccount") return remote.getAccount();
    if (op === "getPlus") return remote.getPlus();
    if (op === "getPlusItems") return { tiers: [], packs: [], latest: UNTIL, refunded: false };
    if (op === "getTracking") return { enabled: false, failure: null };
    throw new Error(`unexpected operation: ${op}`);
  },
}));

const UNTIL = new Date(2030, 0, 8, 12).getTime();

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  remote.getAccount.mockReset();
  remote.getPlus.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  queryClient.clear();
});

const shows = (text: string) => vi.waitFor(() => expect(container.textContent).toContain(text));

async function open(account: AccountState) {
  remote.getAccount.mockResolvedValue(account);
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <TrackingSection />
      </QueryClientProvider>,
    ),
  );
}

/** The user goes to another window and comes back. */
async function comeBack() {
  await act(async () => window.dispatchEvent(new Event("focus")));
}

it("asks the server for nothing while nobody is logged in, also when coming back to the window", async () => {
  await open({ kind: "loggedOut" });
  await shows("登录并开通 Plus 后可使用");
  await comeBack();
  expect(remote.getPlus).not.toHaveBeenCalled();
});

it("shows a pack paid for in the browser once the user comes back", async () => {
  const quota = { used: 0, limit: 500, packLeft: 0, packExpiresAt: null };
  remote.getPlus.mockResolvedValueOnce({ plusUntil: UNTIL, tracking: quota });
  await open({ kind: "loggedIn", email: "lisi@163.com", termsOutdated: false, cloudEmails: 0 });
  await shows("已用 0 / 500 封");
  remote.getPlus.mockResolvedValue({
    plusUntil: UNTIL,
    tracking: { ...quota, packLeft: 100, packExpiresAt: UNTIL },
  });
  await comeBack();
  await shows("额度包剩 100 封");
});
