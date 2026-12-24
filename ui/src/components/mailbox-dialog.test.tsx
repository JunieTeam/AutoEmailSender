// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Provider, RecognizedMailbox } from "@/api/types";
import { MailboxDialog } from "./mailbox-dialog";
import { queryClient } from "@/query-client";

const remote = vi.hoisted(() => ({
  recognize: vi.fn<(input: { address: string }) => Promise<RecognizedMailbox | null>>(),
}));
vi.mock("@/api/call", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/call")>()),
  call: (op: string, input: { address: string }) => {
    if (op === "getProfile") return { name: "林晓" };
    if (op === "recognizeMailbox") return remote.recognize(input);
    throw new Error(`unexpected operation: ${op}`);
  },
}));

const server = (host: string, port: number) => ({ host, port, security: "tls" }) as const;
const hosted: Provider = {
  id: "exmail",
  name: "腾讯企业邮",
  domains: [],
  domestic: true,
  setup: {
    kind: "password",
    smtp: server("smtp.exmail.qq.com", 465),
    imap: server("imap.exmail.qq.com", 993),
    secret: "客户端专用密码",
    steps: [],
    url: "https://exmail.qq.com",
  },
};

const chosen = () => document.querySelector("#mailbox-provider")?.textContent;
const servers = () => ["smtp", "imap"].map((s) => document.querySelector<HTMLInputElement>(`#mailbox-${s}`)?.value);

async function type(field: string, value: string) {
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>(field);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Types the address and goes on to the next field. */
async function address(value: string) {
  await type("#mailbox-address", value);
  await act(async () =>
    document.querySelector("#mailbox-address")?.dispatchEvent(new Event("focusout", { bubbles: true })),
  );
}

const press = (text: string) =>
  act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === text)?.click());

/** Runs with the dialog to add a mailbox open. */
async function adding(run: () => Promise<void>) {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <MailboxDialog mailbox={null} providers={[hosted]} onClose={() => undefined} />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(document.querySelector("#mailbox-address")).not.toBeNull());
  await run();
  await act(async () => root.unmount());
}

/** Has the next domain looked up answered when the test says so. */
function slowly() {
  let answer!: (found: RecognizedMailbox) => void;
  remote.recognize.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  return (found: RecognizedMailbox) => act(async () => answer(found));
}

const own = (host: string): RecognizedMailbox => ({
  kind: "servers",
  smtp: server(`smtp.${host}`, 465),
  imap: server(`imap.${host}`, 993),
});

it("fills in what the domain tells once the address is left, and takes it back with the domain", () =>
  adding(async () => {
    remote.recognize.mockResolvedValueOnce({ kind: "provider", id: "exmail" });
    await address("me@bupt.example");
    await vi.waitFor(() => expect(chosen()).toBe("腾讯企业邮"));
    expect(remote.recognize).toHaveBeenLastCalledWith({ address: "@bupt.example" });

    remote.recognize.mockResolvedValueOnce(own("pku.example"));
    await address("me@pku.example");
    await vi.waitFor(() => expect(chosen()).toContain("其他"));
    await press("服务器设置");
    expect(servers()).toEqual(["smtp.pku.example", "imap.pku.example"]);

    slowly();
    await address("me@slow.example");
    expect(chosen()).toBe("选择服务商");
    expect(servers()).toEqual(["", ""]);
  }));

it("leaves a provider picked by hand while the answer was on its way", () =>
  adding(async () => {
    const answer = slowly();
    await address("me@slow.example");
    await act(async () => document.querySelector<HTMLButtonElement>("#mailbox-provider")?.click());
    await act(async () =>
      [...document.querySelectorAll<HTMLElement>("[role=option]")].find((o) => o.textContent === "腾讯企业邮")?.click(),
    );
    await answer(own("slow.example"));
    expect(chosen()).toBe("腾讯企业邮");
  }));

it("leaves servers changed by hand, whatever is recognized and wherever the address goes", () =>
  adding(async () => {
    const answer = slowly();
    await address("me@pku.example");
    await press("服务器设置");
    await type("#mailbox-smtp", "mail.pku.example");
    await answer(own("pku.example"));
    expect(servers()).toEqual(["mail.pku.example", ""]);
    await address("me@stu.pku.example");
    expect(servers()).toEqual(["mail.pku.example", ""]);
  }));

it("leaves recognized servers once one is changed by hand", () =>
  adding(async () => {
    remote.recognize.mockResolvedValueOnce(own("pku.example"));
    await address("me@pku.example");
    await vi.waitFor(() => expect(chosen()).toContain("其他"));
    await press("服务器设置");
    await type("#mailbox-smtp", "mail.pku.example");
    await address("me@stu.pku.example");
    expect(servers()).toEqual(["mail.pku.example", "imap.pku.example"]);
  }));
