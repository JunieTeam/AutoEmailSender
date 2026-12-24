// @vitest-environment happy-dom
import { QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { ModelProvider, NewModelConfig } from "@/api/types";
import { ModelDialog } from "./model-dialog";
import { queryClient } from "@/query-client";

const remote = vi.hoisted(() => ({ added: vi.fn<(config: NewModelConfig) => void>() }));
vi.mock("@/api/call", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/call")>()),
  call: async (op: string, input: NewModelConfig) => {
    if (op === "addModelConfig") {
      remote.added(input);
      return { id: 1 };
    }
    if (op === "listProviderModels")
      return [{ name: "openai/gpt-6.1-sol", prices: { input: 2, cache: 0.1, output: 10 } }];
    throw new Error(`unexpected operation: ${op}`);
  },
}));

const NONE = { input: null, cache: null, output: null };

const PROVIDERS: ModelProvider[] = [
  {
    id: "deepseek",
    name: "DeepSeek",
    endpoints: [{ region: null, baseUrl: "https://api.deepseek.com", keyUrl: "https://platform.deepseek.com" }],
    currency: "cny",
    peakHours: {
      zone: "北京时间",
      weekdays: [
        [9, 12],
        [14, 18],
      ],
    },
    models: [
      {
        name: "deepseek-flash",
        prices: { input: 2, cache: 0.04, output: 8 },
        offPeak: { input: 1, cache: 0.02, output: 4 },
      },
      {
        name: "deepseek-v4-pro",
        prices: { input: 9, cache: 0.3, output: 27 },
        offPeak: { input: 4.5, cache: 0.15, output: 13.5 },
      },
    ],
  },
  {
    id: "qwen",
    name: "通义千问（阿里云百炼）",
    endpoints: [
      {
        region: { id: "cn-beijing", name: "北京" },
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        keyUrl: "https://bailian.console.aliyun.com",
      },
      {
        region: { id: "ap-southeast-1", name: "新加坡" },
        baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
        keyUrl: "https://bailian.console.aliyun.com",
      },
    ],
    currency: "cny",
    peakHours: null,
    models: [{ name: "qwen3.7-plus", prices: { input: 2, cache: 0.4, output: 8 }, offPeak: null }],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    endpoints: [{ region: null, baseUrl: "https://openrouter.ai/api/v1", keyUrl: "https://openrouter.ai" }],
    currency: "usd",
    peakHours: null,
    models: [],
  },
];

function field(id: string) {
  const input = document.querySelector<HTMLInputElement>(`#${id}`);
  if (!input) throw new Error(`missing field: ${id}`);
  return input;
}

function button(name: string) {
  const found = [...document.querySelectorAll("button")].find((b) => b.textContent === name);
  if (!found) throw new Error(`missing button: ${name}`);
  return found;
}

/** Types `text` in the field in place of what is in it and leaves it, as a user does. */
async function typeIn(id: string, text: string) {
  const input = field(id);
  await act(async () => {
    input.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.blur());
}

/** Opens the list of the field with that id and picks the option so named, as a click does. */
async function choose(id: string, option: string) {
  const list = document.querySelector<HTMLElement>(`#${id}`);
  await act(async () => {
    list?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    list?.click();
  });
  const item = await vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent === option);
    if (!found) throw new Error(`no option ${option}`);
    return found;
  });
  await act(async () => {
    item.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    item.click();
  });
}

/** What the group of price fields shows: input, cache hits, output. */
const prices = (group: string) => ["input", "cache", "output"].map((key) => field(`${group}-${key}`).value);

async function mount(run: () => Promise<void>) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <ModelDialog config={null} providers={PROVIDERS} onClose={() => {}} />
        </QueryClientProvider>,
      ),
    );
    await act(async () => button("单价和名称（选填）").click());
    await run();
  } finally {
    await act(async () => root.unmount());
    queryClient.clear();
    container.remove();
  }
}

it("starts with the provider's recommended model, and offers its others", () =>
  mount(async () => {
    await choose("model-provider", "DeepSeek");
    expect(field("model-model").value).toBe("deepseek-flash");
    expect(prices("model-peak")).toEqual(["2", "0.04", "8"]);
    await choose("model-model", "deepseek-v4-pro");
    expect(field("model-model").value).toBe("deepseek-v4-pro");
    expect(prices("model-peak")).toEqual(["9", "0.3", "27"]);

    await choose("model-provider", "通义千问（阿里云百炼）");
    expect(field("model-model").value).toBe("qwen3.7-plus");
    // This one has none to recommend.
    await choose("model-provider", "OpenRouter");
    expect(field("model-model").value).toBe("");
  }));

it("fills in a known model's official prices and takes back only those it filled in", () =>
  mount(async () => {
    await choose("model-provider", "DeepSeek");
    expect(prices("model-peak")).toEqual(["2", "0.04", "8"]);
    expect(prices("model-off-peak")).toEqual(["1", "0.02", "4"]);

    // Of the prices filled in, only what the user typed stays with a model whose prices are not
    // known, until a known one's prices replace it.
    await typeIn("model-peak-input", "3");
    await typeIn("model-model", "deepseek-chat");
    expect(prices("model-peak")).toEqual(["3", "", ""]);
    expect(prices("model-off-peak")).toEqual(["", "", ""]);
    await typeIn("model-model", "deepseek-flash");
    expect(prices("model-peak")).toEqual(["2", "0.04", "8"]);

    await choose("model-provider", "OpenRouter");
    expect(field("model-prices").textContent).toBe("单价（美元／百万 Token）");
    expect(document.querySelector("#model-off-peak-input")).toBeNull();
  }));

it("asks again for the key and leaves out the prices in another region, and saves the region", () =>
  mount(async () => {
    remote.added.mockReset();
    await choose("model-provider", "通义千问（阿里云百炼）");
    expect(document.body.textContent).toContain("接口地址：https://dashscope.aliyuncs.com/compatible-mode/v1");
    await typeIn("model-api-key", "sk-beijing");
    expect(prices("model-price")).toEqual(["2", "0.4", "8"]);

    // Neither a region's key nor its prices hold in another.
    await choose("model-region", "新加坡");
    expect(document.body.textContent).toContain("接口地址：https://dashscope-intl.aliyuncs.com/compatible-mode/v1");
    expect(field("model-api-key").value).toBe("");
    expect(prices("model-price")).toEqual(["", "", ""]);
    await typeIn("model-api-key", "sk-singapore");
    await act(async () => button("添加").click());
    expect(remote.added).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "qwen",
        region: "ap-southeast-1",
        apiKey: "sk-singapore",
        model: "qwen3.7-plus",
        currency: "cny",
        prices: NONE,
        offPeak: NONE,
      }),
    );
  }));

it("prices a model named before the list came with the list's prices, unless some are filled in", () =>
  mount(async () => {
    await choose("model-provider", "OpenRouter");
    await typeIn("model-api-key", "sk-or");
    await typeIn("model-model", "openai/gpt-6.1-sol");
    await typeIn("model-price-input", "5");
    await act(async () => button("获取列表").click());
    await vi.waitFor(() => expect(document.body.textContent).toContain("获取到 1 个模型"));
    expect(prices("model-price")).toEqual(["5", "", ""]);

    await typeIn("model-price-input", "");
    await act(async () => button("获取列表").click());
    await vi.waitFor(() => expect(prices("model-price")).toEqual(["2", "0.1", "10"]));
    expect(field("model-prices").textContent).toBe("单价（美元／百万 Token）");

    // Another key drops the list, not what it filled in, which still goes with another model.
    await typeIn("model-api-key", "sk-or-2");
    await typeIn("model-model", "openai/gpt-6-luna");
    expect(prices("model-price")).toEqual(["", "", ""]);
  }));
