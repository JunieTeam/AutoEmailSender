// @vitest-environment happy-dom
import { type MutationState, QueryClientProvider, useMutation } from "@tanstack/react-query";
import { type Ref, act, createRef, useImperativeHandle } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useAutosave } from "./autosave";
import { queryClient } from "@/query-client";

type Handle = {
  type: (text: string) => void;
  approve: (text: string) => void;
  last: MutationState<string, Error, string> | undefined;
};

function Box({
  persist,
  onApprove,
  ref,
}: {
  persist: (text: string) => Promise<string>;
  onApprove: (text: string) => Promise<void>;
  ref: Ref<Handle>;
}) {
  const { save, last, scope } = useAutosave<string, string>({
    mutationKey: ["save", 1],
    persist,
    queryKey: ["text", 1],
    store: (_, saved) => saved,
  });
  const approve = useMutation({ scope, mutationFn: onApprove });
  useImperativeHandle(ref, () => ({ type: save.mutate, approve: approve.mutate, last }));
  return null;
}

/** Each save waits to be answered, as over a slow connection. */
function setup() {
  queryClient.clear();
  const box = createRef<Handle>();
  const sent: { text: string; answer: (error?: Error) => void }[] = [];
  const approved: string[] = [];
  const persist = (text: string) =>
    new Promise<string>((resolve, reject) => {
      sent.push({ text, answer: (error) => (error ? reject(error) : resolve(text.trim())) });
    });
  const onApprove = async (text: string) => void approved.push(text);
  act(() =>
    createRoot(document.createElement("div")).render(
      <QueryClientProvider client={queryClient}>
        <Box ref={box} persist={persist} onApprove={onApprove} />
      </QueryClientProvider>,
    ),
  );
  return {
    sent,
    approved,
    last: () => box.current?.last,
    type: (text: string) => act(async () => box.current?.type(text)),
    approve: (text: string) => act(async () => box.current?.approve(text)),
    answer: (index: number, error?: Error) => act(async () => sent[index]?.answer(error)),
  };
}

it("sends only the latest of the edits that came in while a save was under way", async () => {
  const box = setup();
  for (const text of ["王", "王老", "王老师", "王老师好 "]) await box.type(text);
  expect(box.sent.map((s) => s.text)).toEqual(["王"]);
  await box.answer(0);
  await vi.waitFor(() => expect(box.sent.map((s) => s.text)).toEqual(["王", "王老师好 "]));
  await vi.waitFor(() => expect(box.last()).toMatchObject({ status: "pending", variables: "王老师好 " }));
  await box.answer(1);
  await vi.waitFor(() => expect(box.last()).toMatchObject({ status: "success", data: "王老师好" }));
  expect(queryClient.getQueryData(["text", 1])).toBe("王老师好");
});

it("sends the latest edit after a save that failed, and approves only after it", async () => {
  const box = setup();
  for (const text of ["王", "王老", "王老师"]) await box.type(text);
  await box.approve("王老师");
  await box.answer(0, new Error("offline"));
  await vi.waitFor(() => expect(box.sent.map((s) => s.text)).toEqual(["王", "王老师"]));
  expect(box.approved).toEqual([]);
  await box.answer(1);
  await vi.waitFor(() => expect(box.approved).toEqual(["王老师"]));
});
