import {
  type QueryClient,
  type MutationState,
  skipToken,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Paperclip, Send, TriangleAlert } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useEffectEvent, useRef } from "react";
import { call, failureOf, UiError } from "@/api/call";
import { logUiError } from "@/ui-errors";
import { FailureNote } from "@/components/failure";
import type {
  DraftKind,
  FirstDraft,
  Mailbox,
  Material,
  Problem,
  ReplyDraft,
  FollowUpDraft,
  TaskEmail,
} from "@/api/types";
import { Confirm } from "@/components/batch-bar";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip } from "@/components/ui/tooltip";
import { fileSize } from "@/format";
import { uploadMaterial } from "@/material";
import { countProblems } from "@/telemetry";

/** Saves outlive the composer and run in order; approval shares their scope and waits for them. */
export function useDraftSave<Edit, Saved>(
  operation: string,
  query: string,
  mentorId: number,
  persist: (edit: Edit) => Promise<Saved>,
  draftId?: number,
) {
  const queryClient = useQueryClient();
  const mutationKey = draftId === undefined ? [operation, mentorId] : [operation, mentorId, draftId];
  const scope = { id: mutationKey.join(" ") };
  const save = useMutation({
    mutationKey,
    scope,
    mutationFn: persist,
    onSuccess: async (saved) => {
      await queryClient.cancelQueries({ queryKey: [query, mentorId] });
      queryClient.setQueryData([query, mentorId], saved);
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

export type ComposerHandle = { flush: () => Promise<void>; approve: () => void };

type SavedLetter = { subject: string | null; bodyMd: string | null; attachments: number[] };

const NO_LETTER: SavedLetter = { subject: null, bodyMd: null, attachments: [] };

/** Whether two drafts as stored hold the same letter, none being an empty one. */
export function sameLetter(a: SavedLetter | null, b: SavedLetter | null) {
  const [x, y] = [a ?? NO_LETTER, b ?? NO_LETTER];
  return (
    (x.subject ?? "") === (y.subject ?? "") &&
    (x.bodyMd ?? "") === (y.bodyMd ?? "") &&
    x.attachments.length === y.attachments.length &&
    x.attachments.every((id, i) => id === y.attachments[i])
  );
}

function uploadKey(mentorId: number, kind: DraftKind, task?: TaskEmail) {
  return task ? ["uploadLetterMaterial", mentorId, "task", task.id] : ["uploadLetterMaterial", mentorId, kind];
}

/** The latest upload into a letter. Kept past the composer, so a failure is still shown on return. */
export function useLastUpload(mentorId: number, kind: DraftKind, task?: TaskEmail) {
  return useMutationState<MutationState<{ material: Material; applied: boolean }, Error, File>>({
    filters: { mutationKey: uploadKey(mentorId, kind, task) },
    select: (m) => m.state,
  }).at(-1);
}

/** Uploads belong to the mentor, so a remounted editor stays locked until attachment is saved. */
export function useUploading(mentorId: number) {
  return (
    useMutationState({
      filters: { mutationKey: ["uploadLetterMaterial", mentorId], status: "pending" },
    }).length > 0
  );
}

export function LetterProblems({
  problems,
  locked,
  onSalutation,
}: {
  problems: Problem[];
  locked: boolean;
  onSalutation: (salutation: string) => void;
}) {
  return (
    problems.length > 0 && (
      <ul className="flex flex-col gap-2 text-sm text-warning">
        {problems.map((p) => (
          <li key={problemText(p)} className="flex items-start gap-2">
            <TriangleAlert className="mt-0.5 size-4 shrink-0" strokeWidth={1.8} />
            {p.kind === "unsupported_claim" ? (
              <div className="min-w-0 break-words">
                {problemText(p)}
                <p className="text-muted-foreground">{p.reason}</p>
              </div>
            ) : (
              problemText(p)
            )}
            {p.kind === "no_salutation" && (
              <Button
                variant="quiet"
                size="sm"
                className="-my-1 shrink-0"
                disabled={locked}
                onClick={() => onSalutation(p.salutation)}
              >
                加上称呼
              </Button>
            )}
          </li>
        ))}
      </ul>
    )
  );
}

/**
 * What the checks found in a letter, with what the mail domain of the address it goes to says. A
 * lookup that fails shows nothing (docs/design.md#联系) and is tried again on coming back or
 * reconnecting; one that tells is kept.
 */
export function useProblems(checked: Problem[] | undefined, address: string | undefined): Problem[] {
  const domain = useQuery({
    queryKey: ["checkMailDomain", address],
    queryFn: address ? () => call("checkMailDomain", { address }) : skipToken,
    staleTime: Infinity,
    refetchOnReconnect: true,
  });
  return [...(checked ?? []), ...(domain.data ? [domain.data] : [])];
}

/** Why a new letter cannot go yet: there is no address to send it to, or no mailbox to send it from. */
export function sendBlocker(address: string | undefined, mailboxes: Mailbox[] | undefined): ReactNode {
  if (!address) return NO_ADDRESS;
  if (mailboxes?.length !== 0) return null;
  return (
    <>
      尚未添加发信的邮箱，可在
      <Link to="/settings/mailboxes" className="text-brand-text">
        设置 › 邮件 › 邮箱
      </Link>
      里添加
    </>
  );
}

export const NO_ADDRESS = "导师尚未填写邮箱，可在资料里填写";

/** What AI 核对 found no support for, to mark in the letter. */
export function quotes(problems: Problem[]): string[] {
  return problems.flatMap((p) => (p.kind === "unsupported_claim" ? [p.quote] : []));
}

/** Both clicking and the reply shortcut use the same disabled button and problem confirmation. */
export function LetterSend({
  blocker,
  problems,
  disabled,
  onSend,
  buttonRef,
  label = "发送",
  verb = "发送",
}: {
  blocker: ReactNode;
  problems: Problem[];
  disabled: boolean;
  onSend: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
  label?: string;
  /** What the button does, which in a task is approving: a scheduled letter goes out later. */
  verb?: "发送" | "批准";
}) {
  const button = (
    <Button ref={buttonRef} disabled={disabled || !!blocker} onClick={problems.length === 0 ? onSend : undefined}>
      <Send strokeWidth={1.8} />
      {label}
    </Button>
  );
  return (
    <>
      {blocker && <p className="min-w-0 text-sm text-muted-foreground">{blocker}</p>}
      {problems.length > 0 ? (
        <Confirm
          trigger={button}
          message={`还有 ${problems.length} 个问题，仍要${verb}？`}
          action={`仍要${verb}`}
          onConfirm={() => {
            countProblems(problems);
            onSend();
          }}
        />
      ) : (
        button
      )}
    </>
  );
}

function problemText(p: Problem): string {
  if (p.kind === "placeholder") return `“${p.name}”未替换，请改成具体内容或删掉`;
  if (p.kind === "no_salutation") return "正文未称呼导师";
  if (p.kind === "other_mentor") return `草稿里出现了任务中另一位导师的姓名“${p.name}”，请核对`;
  if (p.kind === "recently_contacted") return "最近 7 天内已联系过这位导师，请确认是否需要再次联系";
  if (p.kind === "no_attachment") return "正文提到附件，但尚未添加附件";
  if (p.kind === "large_attachments")
    return `附件共 ${fileSize(p.size)}，超过 2 MB 容易被邮箱限流或拦下，建议压缩后再附上`;
  if (p.kind === "unsupported_claim") return `材料里找不到依据：“${p.quote}”`;
  return `查不到 ${p.domain} 的收信服务器，请核对导师的邮箱地址`;
}

/** Existing materials and an immediate upload share the same attachment picker. */
export function AttachMenu({
  materials,
  attached,
  disabled,
  onAttach,
  mentorId,
  kind,
  onPrepare,
  onUploaded,
  task,
}: {
  materials: Material[];
  attached: Material[];
  disabled: boolean;
  onAttach: (material: Material) => void;
  mentorId: number;
  kind: DraftKind;
  onPrepare: () => Promise<FirstDraft | ReplyDraft | FollowUpDraft | null>;
  onUploaded?: () => void;
  task?: TaskEmail;
}) {
  const queryClient = useQueryClient();
  const picker = useRef<HTMLInputElement>(null);
  const mutationKey = uploadKey(mentorId, kind, task);
  const add = useMutation({
    mutationKey,
    mutationFn: async (file: File) => {
      // Save an untouched template before uploading; completion never closes over its body.
      const prepared = await onPrepare();
      const { id } = await uploadMaterial(file);
      await queryClient.invalidateQueries({ queryKey: ["listMaterials"], refetchType: "all" });
      const updated = queryClient.getQueryData<Material[]>(["listMaterials"]);
      const material = updated?.find((m) => m.id === id);
      if (!material) throw logged(new UiError("材料已添加，但列表未能刷新。请重新打开附件菜单后选择它。"));
      const applied = task
        ? await call("attachTaskMaterial", { ...task, materialId: id })
        : await call("attachDraftMaterial", { mentorId, kind, materialId: id });
      await queryClient.invalidateQueries({
        queryKey: task
          ? ["getTaskDraft", task.id]
          : [
              kind === "first" ? "getFirstDraft" : kind === "follow_up" ? "getFollowUpDraft" : "getReplyDraft",
              mentorId,
            ],
        refetchType: "all",
      });
      if (!applied && prepared) throw logged(new UiError("草稿或材料已发生变化。请重新打开草稿，从附件菜单选择材料。"));
      return { material, applied };
    },
  });
  const last = useLastUpload(mentorId, kind, task);
  // An empty letter has no saved draft. Only the active picker attaches to that local input.
  const complete = useEffectEvent(() => {
    if (last?.status !== "success" || !last.data) return;
    if (last.data.applied) onUploaded?.();
    else onAttach(last.data.material);
    const cache = queryClient.getMutationCache();
    for (const mutation of cache.findAll({ mutationKey, status: "success" })) cache.remove(mutation);
  });
  useEffect(() => {
    if (last?.status === "success") complete();
  }, [last]);
  return (
    <Popover>
      <PopoverTrigger render={<Button type="button" variant="ghost" className="px-2.5" disabled={disabled} />}>
        <Paperclip strokeWidth={1.8} />
        {last?.status === "pending" ? "正在添加附件…" : "添加附件"}
      </PopoverTrigger>
      <PopoverContent align="start" className="flex max-h-[70dvh] flex-col">
        {materials.length === 0 ? (
          <p className="p-1.5 text-sm text-muted-foreground">
            尚未添加材料，可当场添加，或在
            <Link to="/settings/materials" className="text-brand-text">
              设置 › 个人 › 材料
            </Link>
            里添加
          </p>
        ) : (
          materials.map((m) => {
            const taken = attached.find((a) => a.fileName === m.fileName);
            return (
              <button
                key={m.id}
                type="button"
                disabled={taken !== undefined || disabled}
                className="flex flex-col rounded-md px-3 py-2 text-left enabled:hover:bg-muted disabled:opacity-40"
                onClick={() => onAttach(m)}
              >
                <Tooltip content={m.fileName}>
                  <span className="truncate">{m.fileName}</span>
                </Tooltip>
                <span className="text-sm text-muted-foreground">
                  {taken === m ? "已附上" : taken ? "已附上同名文件" : fileSize(m.size)}
                </span>
              </button>
            );
          })
        )}
        <input
          ref={picker}
          type="file"
          accept=".pdf,.docx,.doc"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) add.mutate(file);
          }}
        />
        <Button variant="ghost" disabled={disabled} onClick={() => picker.current?.click()}>
          {last?.status === "pending" ? "正在提取文字…" : "添加新材料"}
        </Button>
      </PopoverContent>
      {/* Outside the menu, which the user may have closed while the file was being read. */}
      {last?.error && (
        <FailureNote
          className="order-last basis-full text-sm text-destructive"
          role="alert"
          lead="未能添加附件："
          failure={failureOf(last.error)}
        />
      )}
    </Popover>
  );
}

/** An error that says something went unexpectedly, logged as it is raised. */
function logged(error: UiError) {
  logUiError(error);
  return error;
}
