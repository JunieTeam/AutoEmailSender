import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { isCallError } from "./api/call";
import { desktop } from "./host";
import { countTelemetry } from "./telemetry";
import { logUiError } from "./ui-errors";

declare module "@tanstack/react-query" {
  interface Register {
    queryMeta: {
      /** Left as it was read when something changes: what the official server or the internet said, of
       * which the app's data tells nothing, and what a dialog goes by while it is open. */
      kept?: true;
    };
    mutationMeta: {
      /** Leaves the rest of the screen as it is, such as a save as the user types. */
      quiet?: true;
      /** One of `useAutosave`'s. */
      autosave?: true;
    };
  }
}

/** An error the core explained is counted by its code; any other is a defect of the UI's own. */
function failed(error: unknown) {
  if (isCallError(error)) countTelemetry(`ui_error.${error.code}`);
  else logUiError(error);
}

// Everything goes to the local core: retrying at once rarely helps and only delays the error, and
// whether the computer is online says nothing about whether a call can run.
export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: failed }),
  mutationCache: new MutationCache({
    onError: failed,
    // An operation is over once the screen shows what came of it, also when it failed.
    onSettled: (_data, _error, _variables, _result, mutation) => (mutation.meta?.quiet ? undefined : refresh()),
  }),
  defaultOptions: {
    queries: { retry: false, networkMode: "always" },
    mutations: { networkMode: "always" },
  },
});

/** Under this key and that of a save, what the next save goes over (autosave.ts): kept as long as the text. */
export const SAVES_OVER = "savesOver";
queryClient.setQueryDefaults([SAVES_OVER], { gcTime: Infinity });

let reading: Promise<void> | undefined;
let following: Promise<void> | undefined;
/** When the last reading began. */
let readAt = 0;

/**
 * Reads everything on screen again, whatever of it changed (docs/development.md#界面); done once all
 * of it is as new as the call. While the page is hidden it only counts as out of date, and is read
 * once the page is back.
 */
export function refresh(): Promise<void> {
  if (reading) {
    // The reading under way may have begun before what changed.
    following ??= reading.then(() => {
      following = undefined;
      return refresh();
    });
    return following;
  }
  readAt = performance.now();
  reading = queryClient
    .invalidateQueries({
      predicate: (query) => !query.meta?.kept,
      refetchType: document.visibilityState === "hidden" ? "none" : "active",
    })
    .finally(() => {
      reading = undefined;
    });
  return reading;
}

/**
 * Reads what `operation` shows again as the user comes back to the window: in the browser or the
 * system's settings beside it, where the app's data tells nothing of it, they may have changed it.
 */
export function useReadOnReturn(operation: string) {
  useEffect(() => {
    const read = () => void queryClient.invalidateQueries({ queryKey: [operation] }, { cancelRefetch: false });
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [operation]);
}

/** How long to leave between readings for changes not made here: a phone's go over the network. */
const APART = desktop ? 0 : 3000;
/** How long an operation of this page's own has to end, which reads again as it does. */
const OWN = 300;
let planned = false;
let toldAt = 0;

/**
 * Something changed: the core says so after every change, those made here included. One of this
 * page's own is left to what follows it, such as leaving the page of what was just deleted.
 */
export function changed() {
  toldAt = performance.now();
  if (planned) return;
  planned = true;
  const wait = Math.max(readAt + APART - toldAt, queryClient.isMutating() > 0 ? OWN : 0);
  setTimeout(() => {
    planned = false;
    if (toldAt >= readAt) void refresh();
  }, wait);
}
