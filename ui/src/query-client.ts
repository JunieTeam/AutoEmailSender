import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query";
import { isCallError } from "./api/call";
import { countTelemetry } from "./telemetry";
import { logUiError } from "./ui-errors";

/** An error the core explained is counted by its code; any other is a defect of the UI's own. */
function failed(error: unknown) {
  if (isCallError(error)) countTelemetry(`ui_error.${error.code}`);
  else logUiError(error);
}

// Everything goes to the local core: retrying at once rarely helps and only delays the error, and
// whether the computer is online says nothing about whether a call can run.
declare module "@tanstack/react-query" {
  interface Register {
    queryMeta: {
      /** Read once as its dialog opens and shown as it was while open, since it is what will be used:
       * what an Agent or a phone does meanwhile does not read it again. */
      kept?: true;
    };
  }
}

/** Reads again what an Agent or a phone may have changed meanwhile, but for what is kept while its
 * dialog is open. */
export function refreshChanged() {
  return queryClient.invalidateQueries({ predicate: (query) => !query.meta?.kept });
}

export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: failed }),
  mutationCache: new MutationCache({ onError: failed }),
  defaultOptions: {
    queries: { retry: false, networkMode: "always" },
    mutations: { networkMode: "always" },
  },
});
