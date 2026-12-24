// @vitest-environment happy-dom
import { type MutationState, QueryClientProvider, useMutation } from "@tanstack/react-query";
import { type Ref, act, createRef, useImperativeHandle } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { bringBack, saveAgain, unsavedTexts, useAutosave } from "./autosave";
import type { CallError } from "./api/types";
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

type Compared = {
  type: (text: string) => void;
  keep: () => void;
  drop: () => void;
  conflict: boolean;
  last: MutationState<string, Error, string> | undefined;
};

function ComparedBox({
  persist,
  ref,
}: {
  persist: (text: string, before: string[] | undefined) => Promise<string>;
  ref: Ref<Compared>;
}) {
  const { save, last, conflict, keep, drop } = useAutosave<string, string, string, string>({
    mutationKey: ["save", 2],
    persist,
    queryKey: ["text", 2],
    store: (_, saved) => saved,
    over: { stored: (text) => text ?? "", edited: (text) => text },
  });
  useImperativeHandle(ref, () => ({ type: save.mutate, keep, drop, conflict, last }));
  return null;
}

const failure = (code: CallError["code"], more: object = {}) =>
  Object.assign(new Error(code), { code, details: null, ...more });

/** A text stored as "原文", whose saves the test answers. */
function compared() {
  const box = createRef<Compared>();
  const sent: { text: string; before: string[] | undefined; answer: (error?: Error) => void }[] = [];
  const persist = (text: string, before: string[] | undefined) =>
    new Promise<string>((resolve, reject) => {
      sent.push({ text, before, answer: (error) => (error ? reject(error) : resolve(text)) });
    });
  const root = createRoot(document.createElement("div"));
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <ComparedBox ref={box} persist={persist} />
      </QueryClientProvider>,
    ),
  );
  return {
    sent,
    box: () => box.current,
    type: (text: string) => act(async () => box.current?.type(text)),
    answer: (index: number, error?: Error) => act(async () => sent[index]?.answer(error)),
    leave: () => act(async () => root.unmount()),
  };
}

it("says what each save goes over, and with it whatever went out unanswered", async () => {
  queryClient.clear();
  queryClient.setQueryData(["text", 2], "原文");
  const box = compared();
  await box.type("一");
  await box.type("二");
  await box.answer(0);
  await vi.waitFor(() => expect(box.sent).toHaveLength(2));
  // The connection breaks off before the second is answered; the third never leaves.
  await box.answer(1, failure("external"));
  await box.type("三");
  await box.answer(2, failure("external", { unsent: true }));
  await box.type("四");
  expect(box.sent.map((s) => [s.text, s.before])).toEqual([
    ["一", ["原文"]],
    ["二", ["一"]],
    ["三", ["一", "二"]],
    ["四", ["一", "二"]],
  ]);
  await box.answer(3);
  // Once saved, the text starts from what is stored again, whoever changed it.
  queryClient.setQueryData(["text", 2], "别处写的");
  await box.type("五");
  expect(box.sent.at(-1)?.before).toEqual(["别处写的"]);
  await box.leave();
});

it("stops at a text changed elsewhere until the user picks one", async () => {
  queryClient.clear();
  queryClient.setQueryData(["text", 2], "原文");
  const box = compared();
  await box.type("这里写的");
  await box.answer(0, failure("changed"));
  await vi.waitFor(() => expect(box.box()?.conflict).toBe(true));
  // Reading what there is now does not make this text go over it by itself.
  queryClient.setQueryData(["text", 2], "别处写的");
  saveAgain(queryClient);
  expect(box.sent).toHaveLength(1);
  await act(async () => box.box()?.keep());
  expect(box.sent[1]).toMatchObject({ text: "这里写的", before: ["别处写的"] });

  await box.answer(1, failure("changed"));
  await vi.waitFor(() => expect(box.box()?.conflict).toBe(true));
  await act(async () => box.box()?.drop());
  await vi.waitFor(() => expect(box.box()?.last).toBeUndefined());
  await box.leave();
});

it("sends again what went out unanswered over the text it went over", async () => {
  queryClient.clear();
  queryClient.setQueryData(["text", 2], "原文");
  const box = compared();
  await box.type("一");
  await box.answer(0);
  await box.type("二");
  await box.answer(1, failure("external"));
  await act(async () => saveAgain(queryClient));
  expect(box.sent[2]).toMatchObject({ text: "二", before: ["一", "二"] });
  await box.answer(2);
  await box.leave();
});

it("brings back what a page left unsaved, and saves it as its page is opened again", async () => {
  queryClient.clear();
  queryClient.setQueryData(["text", 2], "原文");
  const page = compared();
  await page.type("离线写的");
  // Cut off with the page, so it may have been stored.
  const texts = [...unsavedTexts(queryClient)];
  await page.leave();
  queryClient.clear();
  expect(unsavedTexts(queryClient).size).toBe(0);

  expect(texts).toHaveLength(1);
  for (const [save, text] of texts) bringBack(queryClient, save, text, failure("external"));
  const box = compared();
  await vi.waitFor(() => expect(box.sent).toHaveLength(1));
  expect(box.sent[0]).toMatchObject({ text: "离线写的", before: ["原文", "离线写的"] });
  await box.answer(0);
  await vi.waitFor(() => expect(unsavedTexts(queryClient).size).toBe(0));
  await box.leave();
});
