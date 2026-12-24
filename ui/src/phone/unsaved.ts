// What was typed and is not saved, kept by the browser as long as the computer is out of reach: phones
// drop pages in the background, and a page of another version takes this one's place. That version reads
// it too, so what an edit holds may only gain fields it can do without.
import type { QueryClient } from "@tanstack/react-query";
import { bringBack, unsavedTexts } from "@/autosave";
import { unsavedKey } from "./pairings";
import { DISCONNECTED } from "./session";

/** Shows what the last page of this computer left unsaved, and keeps what this one does. */
export function keepUnsaved(client: QueryClient, room: string) {
  const key = unsavedKey(room);
  let kept = localStorage.getItem(key);
  if (kept !== null) bringBack(client, kept);
  client.getMutationCache().subscribe(() =>
    // Later, so that a browser with no room left for it does not fail the save under way.
    queueMicrotask(() => {
      const texts = unsavedTexts(client, DISCONNECTED);
      if (texts === kept) return;
      kept = texts;
      if (texts === null) localStorage.removeItem(key);
      else localStorage.setItem(key, texts);
    }),
  );
}
