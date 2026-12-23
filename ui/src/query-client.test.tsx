// @vitest-environment happy-dom
import { QueryClientProvider, useMutation, useQuery } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { changed, queryClient, refresh } from "./query-client";

/** What the core has, each reading of which waits to be answered. */
const core: { value: number; server: number; reads: (() => void)[]; serverReads: number } = {
  value: 0,
  server: 0,
  reads: [],
  serverReads: 0,
};
let root: Root;
let container: HTMLElement;

const text = (id: string) => container.querySelector(`#${id}`)?.textContent;

function Page() {
  const shown = useQuery({
    queryKey: ["value"],
    queryFn: () => {
      const value = core.value;
      return new Promise<number>((resolve) => core.reads.push(() => resolve(value)));
    },
  });
  const server = useQuery({
    queryKey: ["server"],
    queryFn: () => {
      core.serverReads += 1;
      return core.server;
    },
    meta: { kept: true },
  });
  const add = useMutation({
    mutationFn: async () => {
      core.value += 1;
      // As the core says of every change, before it answers.
      changed();
    },
  });
  const type = useMutation({ mutationFn: async () => void (core.value += 1), meta: { quiet: true } });
  return (
    <>
      <p id="value">{shown.data}</p>
      <p id="server">{server.data}</p>
      <p id="adding">{String(add.isPending)}</p>
      <button id="add" onClick={() => add.mutate()} />
      <button id="type" onClick={() => type.mutate()} />
    </>
  );
}

const render = (page: ReactNode) =>
  act(async () => root.render(<QueryClientProvider client={queryClient}>{page}</QueryClientProvider>));
const click = (id: string) => act(async () => container.querySelector<HTMLElement>(`#${id}`)?.click());
/** Answers the reading under way, of which there is just one. */
const answer = () =>
  act(async () => {
    expect(core.reads).toHaveLength(1);
    core.reads.pop()?.();
  });

beforeEach(async () => {
  Object.assign(core, { value: 0, server: 0, reads: [], serverReads: 0 });
  container = document.createElement("div");
  root = createRoot(container);
  await render(<Page />);
  await answer();
  await vi.waitFor(() => expect(text("value")).toBe("0"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  queryClient.clear();
});

it("ends an operation once the screen shows what came of it, asking no server again", async () => {
  await click("add");
  await vi.waitFor(() => expect(core.reads).toHaveLength(1));
  await vi.waitFor(() => expect(text("adding")).toBe("true"));
  await answer();
  await vi.waitFor(() => expect(text("adding")).toBe("false"));
  expect(text("value")).toBe("1");
  expect(core.serverReads).toBe(1);
  // What the core said of it is not read for once more, after the time it waits for the operation.
  await act(async () => new Promise((resolve) => setTimeout(resolve, 400)));
  expect(core.reads).toHaveLength(0);
});

it("shows what was changed elsewhere, or saved here without a word", async () => {
  core.value = 5;
  await act(async () => changed());
  await vi.waitFor(() => expect(core.reads).toHaveLength(1));
  await answer();
  await vi.waitFor(() => expect(text("value")).toBe("5"));
  await click("type");
  expect(core.reads).toHaveLength(0);
  await act(async () => changed());
  await vi.waitFor(() => expect(core.reads).toHaveLength(1));
  await answer();
  await vi.waitFor(() => expect(text("value")).toBe("6"));
});

it("reads again after a reading that may have begun before the change", async () => {
  let done = false;
  await act(async () => void refresh());
  core.value = 7;
  await act(async () => void refresh().then(() => (done = true)));
  await answer();
  await vi.waitFor(() => expect(core.reads).toHaveLength(1));
  expect(done).toBe(false);
  await answer();
  await vi.waitFor(() => expect(done).toBe(true));
  await vi.waitFor(() => expect(text("value")).toBe("7"));
});
