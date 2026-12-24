import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { useImperativeHandle, useRef, useState, type Ref, type ReactNode } from "react";
import { call, failureOf, UiError } from "@/api/call";
import { callQuery } from "@/api/query";
import { FailureNote } from "@/components/failure";
import type { DraftEdit, Material, MentorDetail, Problem, TaskDraft, TaskSummary } from "@/api/types";
import { waitForSaves } from "@/autosave";
import { useChangedElsewhere } from "@/changed-elsewhere";
import { AiButton, Difference, FactCheckStatus, Rewrite, useFactCheck, useWriting } from "@/components/ai-writing";
import { Attachments } from "@/components/attachments";
import { LetterBody } from "@/components/correspondence";
import {
  AttachMenu,
  type ComposerHandle,
  LetterProblems,
  LetterSend,
  quotes,
  sameLetter,
  sendBlocker,
  storedLetter,
  useDraftSave,
  useLetterChecks,
  useUploading,
} from "@/components/letter-composer";
import { SaveConflict, SaveFailed } from "@/components/autosave";
import { LazyLetterEditor } from "@/components/lazy-letter-editor";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { day, time } from "@/format";
import { letterHtml, letterText } from "@/letter";

/** Task-specific state uses the same saving, picker, rules and approval controls as first letters and replies. */
export function TaskLetter({
  mentor,
  draft,
  task,
  materials,
  placeholders,
  actions,
  onApprove,
  replacing,
  ref,
}: {
  mentor: MentorDetail;
  draft: TaskDraft;
  task: TaskSummary;
  materials: Material[];
  placeholders: string[];
  actions?: ReactNode;
  /** Called as the user approves; what it returns runs once the approval has gone through. */
  onApprove: () => () => void;
  replacing: boolean;
  ref?: Ref<ComposerHandle>;
}) {
  const client = useQueryClient();
  // A follow-up's subject follows from the letter before.
  const compared = (l: DraftEdit | TaskDraft | undefined) =>
    storedLetter(l && { ...l, subject: task.kind === "first" ? l.subject : null });
  const { save, last, scope, flush, conflict, error, retry, keep, drop } = useDraftSave<DraftEdit, TaskDraft>(
    "saveTaskDraft",
    "getTaskDraft",
    draft.id,
    async (input, before) => {
      await call("saveTaskDraft", { ...input, before });
      return call("getTaskDraft", { taskId: task.id, id: draft.id });
    },
    { stored: compared, edited: compared },
  );
  const restored = last?.status !== "success" ? last?.variables : undefined;
  const [letter, setLetter] = useState<DraftEdit>(
    () =>
      restored ?? {
        taskId: task.id,
        id: draft.id,
        subject: draft.subject,
        bodyMd: draft.bodyMd,
        attachments: draft.attachments,
      },
  );
  const [body, setBody] = useState({ version: 0, markdown: letter.bodyMd });
  const { data: stored, isFetching: reading } = useQuery({
    queryKey: ["getTaskDraft", draft.id],
    queryFn: () => call("getTaskDraft", { taskId: task.id, id: draft.id }),
  });
  const changed = useChangedElsewhere(stored, last, sameLetter);
  if (changed) take(changed);
  function take({ subject, bodyMd, attachments }: TaskDraft) {
    setLetter({ ...letter, subject, bodyMd, attachments });
    if (bodyMd !== body.markdown) setBody({ version: body.version + 1, markdown: bodyMd });
  }
  const attached = materials.filter((m) => letter.attachments.includes(m.id));
  const writing = useWriting(mentor.id, { taskId: task.id, id: draft.id });
  const busy = writing.latest?.status === "pending";
  const review =
    writing.latest?.status === "success" && writing.latest.data
      ? { before: letter, after: writing.latest.data }
      : undefined;
  const readOnly = draft.state !== "review" || task.state === "stopped";
  const uploading = useUploading(mentor.id);
  const approveKey = ["approveTaskEmails", draft.id];
  const approving = useMutationState({ filters: { mutationKey: approveKey, status: "pending" } }).length > 0;
  const style = useQuery(callQuery("getLetterStyle"));
  const mailboxes = useQuery(callQuery("listMailboxes"));
  const address = mentor.emails.at(0);
  const checks = useLetterChecks(
    ["checkTaskDraft", letter, mentor.name, mentor.aliases],
    () => call("checkTaskDraft", letter),
    last?.status === "pending",
    address,
  );
  const { problems } = checks;
  async function saved() {
    await waitForSaves(client, ["uploadLetterMaterial", mentor.id], false);
    await flush();
  }
  const factCheck = useFactCheck(["getTaskDraft", draft.id], saved);
  const approve = useMutation({
    mutationKey: approveKey,
    scope,
    onMutate: onApprove,
    mutationFn: async ({ current, known }: { current: DraftEdit; known: Problem[] }) => {
      await saved();
      if (!style.data) throw new UiError("信件样式尚未加载，请稍后再试");
      await checks.recheck(known);
      await call("approveTaskEmails", {
        taskId: task.id,
        emails: [
          {
            ...current,
            attachments: attached.map((m) => m.id),
            html: letterHtml(current.bodyMd, style.data),
            text: letterText(current.bodyMd),
          },
        ],
      });
    },
    onSuccess: (_done, _letter, next) => next(),
  });
  const locked =
    readOnly || busy || uploading || approving || approve.isSuccess || review !== undefined || replacing || conflict;
  const sendButton = useRef<HTMLButtonElement>(null);
  useImperativeHandle(ref, () => ({
    flush: saved,
    approve: () => sendButton.current?.click(),
  }));
  function edit(next: DraftEdit) {
    setLetter(next);
    save.mutate(next);
  }
  function rewrite(next: DraftEdit) {
    save.mutate(next);
    setLetter(next);
    setBody({ version: body.version + 1, markdown: next.bodyMd });
  }
  const blocker = sendBlocker(address, mailboxes.data);
  return (
    <div className="flex flex-col gap-3 px-5 py-4 phone:px-3">
      {conflict && stored && (
        <SaveConflict
          what="这封信"
          onKeep={keep}
          onTake={() => {
            drop();
            take(stored);
          }}
        >
          {!reading && <Difference before={letter} after={stored} />}
        </SaveConflict>
      )}
      {review && !readOnly && <Rewrite {...review} />}
      {readOnly ? (
        <article className="min-w-0 select-text">
          <h3 className="mb-3 font-semibold break-words">{letter.subject || "（无主题）"}</h3>
          <LetterBody markdown={letter.bodyMd} />
        </article>
      ) : (
        <div className={review ? "hidden" : "flex flex-col gap-2"}>
          {task.kind === "follow_up" ? (
            <div className="min-w-0">
              <p className="break-words text-sm font-medium select-text">{letter.subject || "（无主题）"}</p>
              <p className="text-xs text-muted-foreground">主题自动沿用上一封</p>
            </div>
          ) : (
            <Input
              aria-label="主题"
              placeholder="主题"
              value={letter.subject}
              disabled={locked}
              onChange={(e) => edit({ ...letter, subject: e.target.value })}
            />
          )}
          <LazyLetterEditor
            key={body.version}
            id={`task-letter-${draft.id}`}
            markdown={body.markdown}
            placeholders={placeholders}
            unfilled
            quotes={quotes(problems)}
            disabled={locked}
            onChange={(bodyMd) => edit({ ...letter, bodyMd })}
          />
        </div>
      )}
      {draft.previous && (
        <Collapsible className="rounded-lg bg-muted px-3 py-1.5 text-sm">
          <CollapsibleTrigger className="w-full text-foreground">
            <span className="min-w-0 truncate">
              上一封 · {draft.previous.subject ?? "（无主题）"} · {day(draft.previous.sentAt)}{" "}
              {time(draft.previous.sentAt)}
            </span>
          </CollapsibleTrigger>
          <CollapsibleContent className="pb-1.5">
            <div className="select-text">
              <p className="mt-1 break-words text-xs text-muted-foreground">{draft.previous.attribution}</p>
              <p className="mt-2 whitespace-pre-wrap break-words">{draft.previous.bodyText}</p>
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
      <Attachments
        files={attached}
        onRemove={
          locked ? undefined : (m) => edit({ ...letter, attachments: letter.attachments.filter((id) => id !== m.id) })
        }
      />
      {!readOnly && !review && (
        <>
          <LetterProblems
            problems={problems}
            locked={locked}
            onSalutation={(salutation) => rewrite({ ...letter, bodyMd: `${salutation}\n\n${letter.bodyMd}` })}
          />
          <FactCheckStatus check={factCheck} stored={draft.factCheck} />
        </>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {!readOnly &&
          (busy ? (
            <>
              <Button variant="quiet" onClick={writing.forget}>
                取消
              </Button>
              <p className="text-sm text-muted-foreground">AI 正在改写…</p>
            </>
          ) : (
            <AiButton
              modelId={task.modelConfigId}
              blank={false}
              disabled={locked}
              onWrite={() => writing.start({ mentorId: mentor.id, ...letter })}
            />
          ))}
        {!readOnly && (
          <AttachMenu
            materials={materials}
            attached={attached}
            disabled={locked}
            mentorId={mentor.id}
            kind="first"
            task={{ taskId: task.id, id: draft.id }}
            onPrepare={() => save.mutateAsync(letter)}
            onUploaded={() => {
              const current = client.getQueryData<TaskDraft>(["getTaskDraft", draft.id]);
              if (current) {
                setLetter({
                  ...letter,
                  subject: current.subject,
                  bodyMd: current.bodyMd,
                  attachments: current.attachments,
                });
                if (current.bodyMd !== letter.bodyMd) setBody({ version: body.version + 1, markdown: current.bodyMd });
              }
            }}
            onAttach={(m) =>
              edit({
                ...letter,
                attachments: [
                  ...letter.attachments.filter((id) => !attached.some((a) => a.id === id && a.fileName === m.fileName)),
                  m.id,
                ],
              })
            }
          />
        )}
        {actions}
        {last?.status === "pending" && <p className="text-xs text-muted-foreground">保存中…</p>}
        {last?.status === "success" && <p className="text-xs text-muted-foreground">已保存</p>}
        {!readOnly && (
          <div className="ml-auto flex min-w-0 items-center gap-3">
            {review ? (
              <>
                <Button variant="quiet" onClick={writing.forget}>
                  保留原文
                </Button>
                <Button
                  onClick={() => {
                    writing.forget();
                    rewrite({ ...letter, ...review.after });
                    factCheck.start();
                  }}
                >
                  采用修改
                </Button>
              </>
            ) : (
              <LetterSend
                label="批准并查看下一封"
                verb="批准"
                buttonRef={sendButton}
                blocker={blocker}
                problems={problems}
                disabled={locked || !style.data || !mailboxes.data || !letter.subject.trim() || !letter.bodyMd.trim()}
                onSend={() => approve.mutate({ current: letter, known: problems })}
              />
            )}
          </div>
        )}
      </div>
      {error && <SaveFailed what="草稿" error={error} onRetry={retry} />}
      {(checks.error ?? writing.latest?.error ?? style.error ?? mailboxes.error ?? approve.error) && (
        <FailureNote
          className="text-sm text-destructive"
          failure={failureOf(checks.error ?? writing.latest?.error ?? style.error ?? mailboxes.error ?? approve.error)}
        />
      )}
    </div>
  );
}
