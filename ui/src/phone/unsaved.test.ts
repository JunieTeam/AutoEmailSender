// @vitest-environment happy-dom
import { QueryClient } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { bringBack, unsavedTexts } from "@/autosave";
import { forget } from "./pairings";
import { DISCONNECTED } from "./session";
import { keepUnsaved } from "./unsaved";

const text = (edit: string) => JSON.stringify({ edit, over: ["原文"] });
const settled = () => new Promise((resolve) => setTimeout(resolve));

/** A page of the computer, which types without being able to save. */
function page(room = "a") {
  const client = new QueryClient();
  keepUnsaved(client, room);
  return {
    client,
    async type(letter: string, edit: string) {
      client.getMutationCache().clear();
      bringBack(client, letter, text(edit), DISCONNECTED);
      await settled();
    },
  };
}

it("keeps what each of two pages could not save, and drops only what a page saved itself", async () => {
  localStorage.clear();
  const [first, second] = [page(), page()];
  await first.type('["saveFirstDraft",1]', "第一页写的");
  await second.type('["saveFirstDraft",2]', "第二页写的");

  // The browser drops both pages; another shows the texts of both.
  const third = page();
  expect([...unsavedTexts(third.client)]).toEqual([
    ['["saveFirstDraft",1]', text("第一页写的")],
    ['["saveFirstDraft",2]', text("第二页写的")],
  ]);

  // The first page was still there after all, and wrote on before the third saved what it had.
  await first.type('["saveFirstDraft",1]', "第一页接着写的");
  third.client.clear();
  await settled();
  expect([...unsavedTexts(page().client)]).toEqual([['["saveFirstDraft",1]', text("第一页接着写的")]]);
});

it("forgets a computer's texts with its pairing, and no other's", async () => {
  localStorage.clear();
  await page("a").type('["setMentorNote",1]', "甲");
  await page("b").type('["setMentorNote",1]', "乙");
  forget("a");
  expect(unsavedTexts(page("a").client).size).toBe(0);
  expect(unsavedTexts(page("b").client).size).toBe(1);
});
