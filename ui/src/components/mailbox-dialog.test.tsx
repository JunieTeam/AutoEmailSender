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

/** Types the address and goes on to the next field. */
async function address(value: string) {
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>("#mailbox-address");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    document.querySelector("#mailbox-address")?.dispatchEvent(new Event("focusout", { bubbles: true })),
  );
}

it("fills in what the domain tells once the address is left, and takes it back with the domain", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <MailboxDialog mailbox={null} providers={[hosted]} onClose={() => undefined} />
      </QueryClientProvider>,
    ),
  );
  await vi.waitFor(() => expect(document.querySelector("#mailbox-address")).not.toBeNull());

  remote.recognize.mockResolvedValueOnce({ kind: "provider", id: "exmail" });
  await address("me@bupt.example");
  await vi.waitFor(() => expect(chosen()).toBe("腾讯企业邮"));
  expect(remote.recognize).toHaveBeenLastCalledWith({ address: "@bupt.example" });

  remote.recognize.mockResolvedValueOnce({
    kind: "servers",
    smtp: server("smtp.pku.example", 465),
    imap: server("imap.pku.example", 993),
  });
  await address("me@pku.example");
  await vi.waitFor(() => expect(chosen()).toContain("其他"));
  await act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === "服务器设置")?.click());
  expect(servers()).toEqual(["smtp.pku.example", "imap.pku.example"]);

  // A provider picked by hand while a slow answer is on its way stays.
  let answer!: (found: RecognizedMailbox) => void;
  remote.recognize.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await address("me@slow.example");
  expect(chosen()).toBe("选择服务商");
  await act(async () => document.querySelector<HTMLButtonElement>("#mailbox-provider")?.click());
  await act(async () =>
    [...document.querySelectorAll<HTMLElement>("[role=option]")].find((o) => o.textContent === "腾讯企业邮")?.click(),
  );
  expect(chosen()).toBe("腾讯企业邮");
  await act(async () =>
    answer({ kind: "servers", smtp: server("mail.slow.example", 465), imap: server("mail.slow.example", 993) }),
  );
  expect(chosen()).toBe("腾讯企业邮");

  // So do servers typed in meanwhile.
  remote.recognize.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await address("me@other.example");
  await address("me@typed.example");
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>("#mailbox-smtp");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "mail.typed.example");
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () =>
    answer({ kind: "servers", smtp: server("smtp.typed.example", 465), imap: server("imap.typed.example", 993) }),
  );
  expect(servers()[0]).toBe("mail.typed.example");
  await act(async () => root.unmount());
});
