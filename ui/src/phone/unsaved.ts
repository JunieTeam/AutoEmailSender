// What was typed and is not saved, kept by the browser as long as the computer is out of reach: phones
// drop pages in the background, and a page of another version takes this one's place. That version reads
// it too, so what an edit holds may only gain fields it can do without.
import type { QueryClient } from "@tanstack/react-query";
import { bringBack, unsavedTexts } from "@/autosave";
import { unsavedPrefix } from "./pairings";
import { DISCONNECTED } from "./session";

/** Shows what the last pages of this computer left unsaved, and keeps what this one does. */
export function keepUnsaved(client: QueryClient, room: string) {
  const prefix = unsavedPrefix(room);
  // Each text as this page last read or wrote it. Another page may be open beside it, writing its own.
  const kept = new Map<string, string>();
  for (const key of Object.keys(localStorage)) {
    const text = key.startsWith(prefix) && localStorage.getItem(key);
    if (!text) continue;
    const save = key.slice(prefix.length);
    kept.set(save, text);
    bringBack(client, save, text, DISCONNECTED);
  }
  function keep() {
    const texts = unsavedTexts(client);
    for (const [save, text] of texts) {
      if (kept.get(save) === text) continue;
      kept.set(save, text);
      localStorage.setItem(prefix + save, text);
    }
    for (const [save, text] of kept) {
      if (texts.has(save)) continue;
      kept.delete(save);
      if (localStorage.getItem(prefix + save) === text) localStorage.removeItem(prefix + save);
    }
  }
  // Later, so that a browser with no room left for it does not fail the save under way.
  client.getMutationCache().subscribe(() => queueMicrotask(keep));
}
