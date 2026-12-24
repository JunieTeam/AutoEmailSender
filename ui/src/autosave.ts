import {
  dehydrate,
  hydrate,
  type Mutation,
  type MutationState,
  type QueryClient,
  type QueryKey,
  useMutation,
  useMutationState,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useEffectEvent } from "react";
import { errorCode, isCutOff } from "@/api/call";
import { SAVES_OVER } from "@/query-client";

/**
 * Saves as the user types. The saves under one key run one at a time and outlive the page, so the
 * last text wins even after leaving and coming back quickly, and `last` holds it until it is saved.
 * Every edit carries all that is not saved yet: one still waiting its turn when a newer comes in is
 * not sent, so that typing over a slow connection does not run ahead of the saving.
 *
 * With `over`, a save says what it goes over: the text as it was read when the user began to change
 * it, and whatever was sent since without hearing back. The core refuses it when what it has is
 * none of these (docs/development.md#界面). `conflict` is then set and nothing is saved until the
 * user picks this text, by `keep`, or gives it up, by `drop`. `error` is why else it is not saved.
 */
export function useAutosave<Edit, Saved, Cached = Saved, Stored = never>({
  mutationKey,
  persist,
  queryKey,
  store,
  over,
}: {
  mutationKey: QueryKey;
  persist: (edit: Edit, before: Stored[] | undefined) => Promise<Saved>;
  /** The query that shows what is saved, and how it takes in what a save stored. */
  queryKey: QueryKey;
  store: (cached: Cached | undefined, saved: Saved) => Cached | undefined;
  /** The text as the core compares it: of what is stored, and of an edit. */
  over?: { stored: (cached: Cached | undefined) => Stored; edited: (edit: Edit) => Stored };
}) {
  const queryClient = useQueryClient();
  const saves = queryClient.getMutationCache();
  const scope = { id: mutationKey.join(" ") };
  const overKey = [SAVES_OVER, ...mutationKey];
  const goesOver = (texts: Stored[] | undefined) => queryClient.setQueryData<Stored[]>(overKey, texts);
  const save = useMutation({
    mutationKey,
    scope,
    // Until it is saved the text is nowhere else, however long the page is away from it.
    gcTime: Infinity,
    meta: { quiet: true, autosave: true },
    onMutate: () => {
      const previous = saves.findAll({ mutationKey }).at(-2)?.state.status;
      if (over && (previous === undefined || previous === "success"))
        goesOver([over.stored(queryClient.getQueryData<Cached>(queryKey))]);
    },
    mutationFn: async (edit: Edit): Promise<Saved | undefined> => {
      if (saves.findAll({ mutationKey }).at(-1)?.state.variables !== edit) return undefined;
      const before = queryClient.getQueryData<Stored[]>(overKey);
      if (over && before) goesOver([...before, over.edited(edit)]);
      let saved: Saved;
      try {
        saved = await persist(edit, before);
      } catch (error) {
        if (isCutOff(error) && error.unsent) goesOver(before);
        if (errorCode(error) === "changed") void queryClient.invalidateQueries({ queryKey });
        throw error;
      }
      // A load still under way may have read what was there before, so it must not land afterwards.
      await queryClient.cancelQueries({ queryKey });
      const cached = queryClient.setQueryData<Cached>(queryKey, (c) => store(c, saved));
      if (over) goesOver([over.stored(cached)]);
      for (const earlier of saves.findAll({ mutationKey }))
        if (earlier.state.status !== "pending") saves.remove(earlier);
      return saved;
    },
  });
  const last = useMutationState<MutationState<Saved, Error, Edit>>({
    filters: { mutationKey },
    select: (m) => m.state,
  }).at(-1);
  const failure = last?.status === "error" ? last.error : null;
  const conflict = errorCode(failure) === "changed";
  const retry = () => {
    if (last?.variables !== undefined) save.mutate(last.variables);
  };
  // Text that could not be saved while the page was away is tried again as it is back.
  const onReturn = useEffectEvent(() => {
    if (failure && !conflict) retry();
  });
  useEffect(() => onReturn(), []);
  return {
    save,
    last,
    scope,
    flush: () => waitForSaves(queryClient, mutationKey),
    conflict,
    error: conflict ? null : failure,
    retry,
    keep: () => {
      if (over) goesOver([over.stored(queryClient.getQueryData<Cached>(queryKey))]);
      retry();
    },
    drop: () => {
      for (const given of saves.findAll({ mutationKey })) saves.remove(given);
    },
  };
}

/** The latest save of each text, where it is not done. */
function unsaved(client: QueryClient): Mutation[] {
  const latest = new Map<string, Mutation>();
  for (const save of client.getMutationCache().getAll())
    if (save.meta?.autosave) latest.set(JSON.stringify(save.options.mutationKey), save);
  return [...latest.values()].filter((save) => save.state.status !== "success");
}

/** Tries again what could not be saved, as once a phone's connection is back. */
export function saveAgain(client: QueryClient) {
  for (const save of unsaved(client))
    if (save.state.status === "error" && errorCode(save.state.error) !== "changed" && save.options.mutationFn)
      // The page it belongs to shows it when it fails.
      save.execute(save.state.variables).catch(() => undefined);
}

/** What is not saved, with what it goes over, for `bringBack`; none when all is saved. */
export function unsavedTexts(client: QueryClient, why: unknown): string | null {
  const texts = unsaved(client);
  if (texts.length === 0) return null;
  const { mutations, queries } = dehydrate(client, {
    shouldDehydrateMutation: (m) => texts.some((text) => text.mutationId === m.mutationId),
    shouldDehydrateQuery: ({ queryKey }) => queryKey[0] === SAVES_OVER,
  });
  // A save cut off with the page has failed.
  return JSON.stringify({
    mutations: mutations.map((m) => ({ ...m, state: { ...m.state, status: "error", isPaused: false, error: why } })),
    queries,
  });
}

/** Shows unsaved texts again where they were typed, which saves them as their page is opened. */
export function bringBack(client: QueryClient, texts: string) {
  const forever = { gcTime: Infinity };
  hydrate(client, JSON.parse(texts), { defaultOptions: { queries: forever, mutations: forever } });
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
