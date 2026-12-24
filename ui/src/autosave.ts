import {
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
  const goesOver = () => queryClient.getQueryData<Stored[]>(overKey(mutationKey));
  const setGoesOver = (texts: Stored[] | undefined) => setOver(queryClient, mutationKey, texts);
  const save = useMutation({
    ...KEPT,
    mutationKey,
    scope,
    onMutate: () => {
      if (over && !goesOver()) setGoesOver([over.stored(queryClient.getQueryData<Cached>(queryKey))]);
    },
    mutationFn: async (edit: Edit): Promise<Saved | undefined> => {
      const latest = () => saves.findAll({ mutationKey }).at(-1)?.state.variables === edit;
      if (!latest()) return undefined;
      const before = goesOver();
      if (over && before) setGoesOver([...before, over.edited(edit)]);
      let saved: Saved;
      try {
        saved = await persist(edit, before);
      } catch (error) {
        if (isCutOff(error) && error.unsent) setGoesOver(before);
        if (errorCode(error) === "changed") void queryClient.invalidateQueries({ queryKey });
        throw error;
      }
      // A load still under way may have read what was there before, so it must not land afterwards.
      await queryClient.cancelQueries({ queryKey });
      const cached = queryClient.setQueryData<Cached>(queryKey, (c) => store(c, saved));
      if (over) setGoesOver(latest() ? undefined : [over.stored(cached)]);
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
      if (over) setGoesOver([over.stored(queryClient.getQueryData<Cached>(queryKey))]);
      retry();
    },
    drop: () => {
      for (const given of saves.findAll({ mutationKey })) saves.remove(given);
      setGoesOver(undefined);
    },
  };
}

/** Until it is saved the text is nowhere else, however long the page is away from it. */
const KEPT = { gcTime: Infinity, meta: { quiet: true, autosave: true } } as const;

/** Under this key, what the next of these saves goes over, for as long as there is a change not saved. */
const overKey = (mutationKey: QueryKey): QueryKey => [SAVES_OVER, ...mutationKey];

function setOver(client: QueryClient, mutationKey: QueryKey, texts: unknown[] | undefined) {
  if (texts) client.setQueryData(overKey(mutationKey), texts);
  else client.removeQueries({ queryKey: overKey(mutationKey), exact: true });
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

/** What is not saved, with what it goes over, each by its save, for `bringBack`. */
export function unsavedTexts(client: QueryClient): Map<string, string> {
  return new Map(
    unsaved(client).map(({ options: { mutationKey = [] }, state }) => [
      JSON.stringify(mutationKey),
      JSON.stringify({ edit: state.variables, over: client.getQueryData(overKey(mutationKey)) }),
    ]),
  );
}

/** Shows an unsaved text again where it was typed, as one that failed because of `error`; opening its page saves it. */
export function bringBack(client: QueryClient, save: string, text: string, error: unknown) {
  const mutationKey: QueryKey = JSON.parse(save);
  const { edit, over }: { edit: unknown; over?: unknown[] } = JSON.parse(text);
  setOver(client, mutationKey, over);
  client.getMutationCache().build(
    client,
    { ...KEPT, mutationKey },
    {
      status: "error",
      variables: edit,
      error,
      failureReason: error,
      failureCount: 1,
      submittedAt: 0,
      isPaused: false,
      data: undefined,
      context: undefined,
    },
  );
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
