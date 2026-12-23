import {
  type MutationState,
  type QueryClient,
  type QueryKey,
  useMutation,
  useMutationState,
  useQueryClient,
} from "@tanstack/react-query";

/**
 * Saves as the user types. The saves under one key run one at a time and outlive the page, so the
 * last text wins even after leaving and coming back quickly, and `last` holds it until it is saved.
 * Every edit carries all that is not saved yet: one still waiting its turn when a newer comes in is
 * not sent, so that typing over a slow connection does not run ahead of the saving.
 */
export function useAutosave<Edit, Saved, Cached = Saved>({
  mutationKey,
  persist,
  queryKey,
  store,
}: {
  mutationKey: QueryKey;
  persist: (edit: Edit) => Promise<Saved>;
  /** The query that shows what is saved, and how it takes in what a save stored. */
  queryKey: QueryKey;
  store: (cached: Cached | undefined, saved: Saved) => Cached | undefined;
}) {
  const queryClient = useQueryClient();
  const scope = { id: mutationKey.join(" ") };
  const save = useMutation({
    mutationKey,
    scope,
    meta: { quiet: true },
    mutationFn: async (edit: Edit): Promise<Saved | undefined> => {
      if (queryClient.getMutationCache().findAll({ mutationKey }).at(-1)?.state.variables !== edit) return undefined;
      const saved = await persist(edit);
      // A load still under way may have read what was there before, so it must not land afterwards.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<Cached>(queryKey, (cached) => store(cached, saved));
      return saved;
    },
  });
  const last = useMutationState<MutationState<Saved, Error, Edit>>({
    filters: { mutationKey },
    select: (m) => m.state,
  }).at(-1);
  return { save, last, scope, flush: () => waitForSaves(queryClient, mutationKey) };
}

/** A failed save keeps batch navigation on the current draft. */
export function waitForSaves(client: QueryClient, mutationKey: readonly unknown[], rejectError = true): Promise<void> {
  const cache = client.getMutationCache();
  return new Promise((resolve, reject) => {
    function check() {
      const mutations = cache.findAll({ mutationKey });
      if (mutations.some((m) => m.state.status === "pending")) return;
      stop();
      const last = mutations.at(-1);
      if (rejectError && last?.state.status === "error") reject(last.state.error);
      else resolve();
    }
    const stop = cache.subscribe(check);
    check();
  });
}
