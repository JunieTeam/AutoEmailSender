import { skipToken, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { call, failureOf, UiError } from "@/api/call";
import { callQuery } from "@/api/query";
import { FailureNote } from "@/components/failure";
import type {
  Material,
  MentorDetail,
  Problem,
  ReplyDraft,
  ReplyDraftEdit,
  ReplyTarget,
  FollowUpDraft,
} from "@/api/types";
import {
  AiButton,
  FactCheckStatus,
  forgetWriting,
  Rewrite,
  useFactCheck,
  useReplyWritingTarget,
  useWriting,
} from "@/components/ai-writing";
import { TemplateMenu } from "@/components/first-letter";
import { Confirm } from "@/components/batch-bar";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";
import { Tooltip } from "@/components/ui/tooltip";
import { Attachments } from "@/components/attachments";
import {
  AttachMenu,
  LetterProblems,
  LetterSend,
  NO_ADDRESS,
  quotes,
  storedLetter,
  useDraftSave,
  useLastUpload,
  useLetterChecks,
  useUploading,
} from "@/components/letter-composer";
import { LetterDifference, SaveConflict, SaveFailed } from "@/components/autosave";
import { LazyLetterEditor } from "@/components/lazy-letter-editor";
import { usePlaceholders } from "@/components/template-dialog";
import { composing } from "@/composing";
import { day, time } from "@/format";
import { letterHtml, letterText } from "@/letter";

/** The reply composer is shared by the mentor page and the conversation page. */
export function ReplyLetter({
  mentor,
  selected,
}: {
  mentor: MentorDetail;
  selected: { id: number; version: number } | null;
}) {
  const draft = useQuery({
    queryKey: ["getReplyDraft", mentor.id],
    queryFn: () => call("getReplyDraft", { id: mentor.id }),
  });
  const latest = useQuery({
    queryKey: ["getReplyTarget", mentor.id],
    queryFn: () => call("getReplyTarget", { mentorId: mentor.id, id: null }),
  });
  const materials = useQuery(callQuery("listMaterials"));
  const placeholders = usePlaceholders();
  const error = draft.error ?? latest.error ?? materials.error ?? placeholders.error;
  if (error)
    return (
      <FailureNote
        className="px-5 py-4 text-sm text-destructive"
        lead="回复草稿未能加载："
        failure={failureOf(error)}
      />
    );
  if (draft.isSuccess && latest.isSuccess && !draft.data && !latest.data) {
    return (
      <p className="mt-auto border-t border-border px-5 py-3 text-sm text-muted-foreground phone:px-3">
        这些信缺少邮件编号，无法在原线程里回复，请到邮箱里回复
      </p>
    );
  }
  return (
    draft.isSuccess &&
    latest.isSuccess &&
    materials.data &&
    placeholders.data && (
      <Composer
        key={mentor.id}
        mentor={mentor}
        latest={latest.data}
        selected={selected}
        materials={materials.data}
        placeholders={placeholders.data}
      />
    )
  );
}

/** Follow-ups keep a fixed outgoing target while sharing the reply editor and save lifecycle. */
export function FollowUpLetter({ mentor }: { mentor: MentorDetail }) {
  const draft = useQuery({
    queryKey: ["getFollowUpDraft", mentor.id],
    queryFn: () => call("getFollowUpDraft", { id: mentor.id }),
  });
  const materials = useQuery(callQuery("listMaterials"));
  const placeholders = usePlaceholders();
  const error = draft.error ?? materials.error ?? placeholders.error;
  if (error)
    return (
      <FailureNote
        className="px-5 py-4 text-sm text-destructive"
        lead="追问草稿未能加载："
        failure={failureOf(error)}
      />
    );
  return (
    draft.data &&
    materials.data &&
    placeholders.data && (
      <Composer
        key={draft.data.id}
        mentor={mentor}
        latest={draft.data.target}
        selected={null}
        materials={materials.data}
        placeholders={placeholders.data}
        followUpId={draft.data.id}
      />
    )
  );
}

type ThreadTarget = Omit<ReplyTarget, "id">;

/** The message a letter answers, as the composer names it. */
function targetText({ subject, fromAddress, sentAt }: ThreadTarget) {
  return `“${subject ?? "无主题"}” · ${fromAddress} · ${day(sentAt)} ${time(sentAt)}`;
}

function Composer({
  mentor,
  latest,
  selected,
  materials,
  placeholders,
  followUpId = null,
}: {
  mentor: MentorDetail;
  latest: ThreadTarget | null;
  selected: { id: number; version: number } | null;
  materials: Material[];
  placeholders: string[];
  followUpId?: number | null;
}) {
  const mentorId = mentor.id;
  const followUp = followUpId !== null;
  const draftQuery = followUp ? "getFollowUpDraft" : "getReplyDraft";
  const label = followUp ? "追问" : "回复";
  const queryClient = useQueryClient();
  // Loaded before the composer is shown. Read here rather than handed down: rendered for a save
  // that has just settled, the composer must see the draft it stored, which the owner may not yet.
  const { data, isFetching: reading } = useQuery({
    queryKey: [draftQuery, mentorId],
    queryFn: (): Promise<ReplyDraft | FollowUpDraft | null> =>
      followUp ? call("getFollowUpDraft", { id: mentorId }) : call("getReplyDraft", { id: mentorId }),
  });
  const draft = data ?? null;
  const { save, last, scope, flush, conflict, error, retry, keep, drop } = useDraftSave<
    { letter: ReplyDraftEdit; target: ThreadTarget | null },
    ReplyDraft | FollowUpDraft | null
  >(
    followUp ? "saveFollowUpDraft" : "saveReplyDraft",
    draftQuery,
    mentorId,
    ({ letter }, before) =>
      followUpId !== null
        ? call("saveFollowUpDraft", { ...letter, draftId: followUpId, before })
        : call("saveReplyDraft", { ...letter, before }),
    { stored: storedLetter, edited: ({ letter }) => storedLetter(letter) },
    followUpId ?? undefined,
  );
  const restored = last?.status !== "success" ? last?.variables : undefined;
  // Saved content comes from the query; only an unfinished save overrides it.
  const [editing, setEditing] = useState(restored);
  const [choice, setChoice] = useState<ThreadTarget | null>(null);
  const aiTarget = useReplyWritingTarget(mentorId);
  const shownTarget = editing ? editing.target : (choice ?? (draft ? draft.target : (aiTarget ?? latest)));
  const letter: ReplyDraftEdit = editing?.letter ?? {
    mentorId,
    replyTo: shownTarget?.messageId ?? draft?.replyTo ?? "",
    bodyMd: draft?.bodyMd ?? "",
    attachments: draft?.attachments ?? [],
  };
  const [body, setBody] = useState({ version: 0, markdown: letter.bodyMd });
  if (editing && last?.status === "success" && last.variables === editing) {
    setEditing(undefined);
    if (last.data) setChoice(null);
    // Saving may normalize whitespace; it must not replace the editor the user is typing in.
    setBody({ ...body, markdown: last.data?.bodyMd ?? "" });
  } else if (body.markdown !== letter.bodyMd) {
    // Approval, withdrawal or a reload replaces the content rather than acknowledging a save.
    setBody({ version: body.version + 1, markdown: letter.bodyMd });
  }
  const approveKey = followUpId !== null ? ["approveFollowUp", mentorId, followUpId] : ["approveReply", mentorId];
  const approvals = useMutationState({
    filters: { mutationKey: approveKey },
    select: (m) => m.state,
  });
  const approving = approvals.some((m) => m.status === "pending");
  const discard = useMutation({
    scope,
    mutationFn: () => (followUpId !== null ? call("discardFollowUpDraft", { id: followUpId }) : Promise.resolve()),
    onSuccess: () => {
      writing.forget();
      factCheck.forget();
    },
  });
  const uploading = useUploading(mentorId);
  const upload = useLastUpload(mentorId, followUp ? "follow_up" : "reply");
  const chosen = useQuery({
    queryKey: ["getReplyTarget", mentorId, selected?.id],
    queryFn: selected ? () => call("getReplyTarget", { mentorId, id: selected.id }) : skipToken,
  });
  const [selection, setSelection] = useState({ version: 0, previousReplyTo: "" });
  const selecting = selected !== null && selection.version !== selected.version;
  const writing = useWriting(mentorId, undefined, followUpId ?? undefined, followUp ? undefined : letter.replyTo);
  const answer = !selecting && writing.latest?.status === "success" ? writing.latest.data : undefined;
  const busy = writing.latest?.status === "pending";
  const fills = answer !== undefined && letter.bodyMd.trim() === "";
  const review =
    answer && !fills
      ? { before: { subject: "", bodyMd: letter.bodyMd }, after: { ...answer, subject: "" } }
      : undefined;
  const factCheck = useFactCheck([draftQuery, mentorId], flush);
  const fill = useEffectEvent(() => {
    if (answer) {
      writing.forget();
      rewrite(answer.bodyMd);
      factCheck.start();
    }
  });
  useEffect(() => {
    if (answer && fills) fill();
  }, [answer, fills]);
  const locked = approving || discard.isPending || uploading || busy || review !== undefined || conflict;
  const canSelect = !approving && !discard.isPending && !uploading;
  // docs/ui.md#写信和往来: a line, open while something is in it. Once the user has opened it or been in
  // it, it stays open until sent or folded back, which it can be only while there is nothing in it.
  const [expanded, setExpanded] = useState(false);
  const [focusing, setFocusing] = useState(false);
  // Folds once the letter is sent, by this box or one left while the approval was under way; an
  // approval from before the box was shown, such as of a letter since withdrawn, does not count.
  const approval = approvals.at(-1);
  const [seenApproval, setSeenApproval] = useState(approval);
  if (approval !== seenApproval) {
    setSeenApproval(approval);
    if (approval?.status === "success") setExpanded(false);
  }
  if (canSelect && selecting && chosen.data?.messageId) {
    setExpanded(true);
    setFocusing(true);
    setSelection({ version: selected.version, previousReplyTo: letter.replyTo });
    setChoice(chosen.data);
    setEditing({ letter: { ...letter, replyTo: chosen.data.messageId }, target: chosen.data });
  }
  const persistTarget = useEffectEvent(() => {
    if (!editing?.target?.messageId) return;
    if (selection.previousReplyTo !== editing.letter.replyTo)
      forgetWriting(queryClient, ["writeReply", mentorId, selection.previousReplyTo]);
    save.mutate(editing);
  });
  useEffect(() => {
    if (selection.version > 0) persistTarget();
  }, [selection]);
  const style = useQuery(callQuery("getLetterStyle"));
  const address = mentor.emails.at(0);
  const checks = useLetterChecks(
    [followUp ? "checkFollowUpDraft" : "checkReplyDraft", letter, mentor.name, mentor.aliases],
    () => call(followUp ? "checkFollowUpDraft" : "checkReplyDraft", letter),
    last?.status === "pending",
    address,
  );
  const { problems } = checks;
  const attached = materials.filter((m) => letter.attachments.includes(m.id));
  const approve = useMutation({
    mutationKey: approveKey,
    scope,
    mutationFn: async ({ current, known }: { current: ReplyDraftEdit; known: Problem[] }) => {
      const saved = queryClient.getQueryData<ReplyDraft | FollowUpDraft | null>([draftQuery, mentorId]);
      if (!saved || saved.replyTo !== current.replyTo || (saved.bodyMd ?? "") !== current.bodyMd)
        throw new UiError(`${label}未能保存，请修改正文后重试`);
      if (!style.data) throw new UiError("信件样式尚未加载，请稍后再试");
      await checks.recheck(known);
      await call(followUp ? "approveFollowUp" : "approveReply", {
        mentorId,
        draftId: saved.id,
        replyTo: current.replyTo,
        bodyMd: current.bodyMd,
        attachments: current.attachments,
        html: letterHtml(current.bodyMd, style.data),
        text: letterText(current.bodyMd),
      });
    },
    onSuccess: () => {
      writing.forget();
      factCheck.forget();
    },
  });
  function edit(next: ReplyDraftEdit) {
    const edited = { letter: next, target: shownTarget };
    setEditing(edited);
    setBody({ ...body, markdown: next.bodyMd });
    save.mutate(edited);
  }
  function rewrite(markdown: string) {
    edit({ ...letter, bodyMd: markdown });
    setBody({ version: body.version + 1, markdown });
  }
  const blocker = !address
    ? NO_ADDRESS
    : !shownTarget
      ? followUp
        ? "上一封已不在往来里，请放弃这份追问后重新选择"
        : "回复的那封信已不在往来里，请点另一封回信旁的“回复”"
      : !shownTarget.messageId
        ? "这封信缺少邮件编号，无法在原线程里回复，请到邮箱里回复"
        : null;
  const approveError = approvals.at(-1)?.error;
  // Anything shown in the box, an error included, keeps it open: folded, it would go unseen.
  // An error that comes up while folded, such as for the letter chosen to answer, opens it.
  const failed = !!(
    discard.error ??
    writing.latest?.error ??
    last?.error ??
    upload?.error ??
    checks.error ??
    chosen.error ??
    style.error ??
    approveError
  );
  const held =
    followUp ||
    !!draft ||
    letter.bodyMd.trim() !== "" ||
    letter.attachments.length > 0 ||
    uploading ||
    busy ||
    review !== undefined ||
    approving ||
    failed;
  const open = expanded || held;
  const sendButton = useRef<HTMLButtonElement>(null);
  return (
    <section aria-label={`${label}导师`} className="mt-auto shrink-0 border-t border-border bg-background">
      {!open && (
        <button
          type="button"
          className="m-3 flex h-10 w-[calc(100%-1.5rem)] items-center rounded-lg bg-muted px-3 text-left text-sm text-muted-foreground transition-colors hover:bg-press"
          onClick={() => {
            setExpanded(true);
            setFocusing(true);
          }}
        >
          {label} {mentor.name}…
        </button>
      )}
      <Collapsible open={open}>
        <CollapsibleContent
          className="flex max-h-[65dvh] flex-col gap-2 overflow-y-auto px-5 py-3 phone:px-3 [&>*]:shrink-0"
          // Once in it, the user does not have it fold under the cursor when it is emptied.
          onFocus={() => setExpanded(true)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              (e.metaKey || e.ctrlKey) &&
              !composing(e) &&
              e.target instanceof HTMLElement &&
              e.currentTarget.contains(e.target)
            ) {
              e.preventDefault();
              sendButton.current?.click();
            }
          }}
        >
          <div className="flex items-start gap-2">
            <div className="min-w-0 grow">
              <p className="truncate text-sm font-medium">
                {label} {mentor.name}
              </p>
              {shownTarget && (
                <Tooltip content={shownTarget.subject ?? undefined}>
                  <p className="truncate text-xs text-muted-foreground">{targetText(shownTarget)}</p>
                </Tooltip>
              )}
            </div>
            {!held && (
              <Button variant="ghost" size="sm" onClick={() => setExpanded(false)}>
                收起
              </Button>
            )}
            {followUp && (
              <Confirm
                trigger={
                  <Button variant="ghost" size="sm" disabled={locked}>
                    放弃追问
                  </Button>
                }
                message="放弃这份追问草稿？已保存的正文和取消原因会保留在往来里。"
                action="放弃追问"
                onConfirm={() => discard.mutate()}
              />
            )}
          </div>
          {followUp && (
            <p className="text-xs text-muted-foreground">
              主题自动沿用上一封。AI 起草会将之前发出的信交给所选模型参考。
            </p>
          )}
          {conflict && (
            <SaveConflict
              what={`这份${label}`}
              onKeep={keep}
              onTake={() => {
                drop();
                setChoice(null);
                setEditing(undefined);
              }}
            >
              {!reading && (
                <LetterDifference
                  here={{ ...letter, answers: shownTarget ? targetText(shownTarget) : undefined }}
                  there={{
                    bodyMd: draft?.bodyMd ?? null,
                    attachments: draft?.attachments ?? [],
                    answers: draft?.target ? targetText(draft.target) : undefined,
                  }}
                  materials={materials}
                />
              )}
            </SaveConflict>
          )}
          {review && <Rewrite {...review} />}
          <LazyLetterEditor
            key={body.version}
            id={`reply-letter-${mentorId}`}
            markdown={body.markdown}
            placeholders={placeholders}
            unfilled
            compact
            quotes={quotes(problems)}
            focus={focusing}
            onFocused={() => setFocusing(false)}
            disabled={locked}
            onChange={(bodyMd) => edit({ ...letter, bodyMd })}
          />
          <Attachments
            files={attached}
            onRemove={
              locked
                ? undefined
                : (m) => edit({ ...letter, attachments: letter.attachments.filter((id) => id !== m.id) })
            }
          />
          <LetterProblems
            problems={problems}
            locked={locked}
            onSalutation={(salutation) => rewrite(`${salutation}\n\n${letter.bodyMd}`)}
          />
          {!review && <FactCheckStatus check={factCheck} stored={draft?.factCheck} />}
          <div className="flex flex-wrap items-center gap-2">
            {busy ? (
              <>
                <Button variant="quiet" onClick={writing.forget}>
                  取消
                </Button>
                <span className="text-sm text-muted-foreground">
                  AI 正在{writing.latest?.variables?.bodyMd.trim() ? "改写" : "起草"}…
                </span>
              </>
            ) : (
              <AiButton
                blank={!letter.bodyMd.trim()}
                disabled={locked || !shownTarget?.messageId || chosen.isLoading}
                onWrite={() => writing.start({ ...letter, subject: "", replyTarget: shownTarget })}
              />
            )}
            {followUp && (
              <TemplateMenu
                mentorId={mentorId}
                disabled={locked}
                written={!!letter.bodyMd.trim()}
                bodyOnly
                onApply={(filled) => rewrite(filled.bodyMd)}
              />
            )}
            <AttachMenu
              materials={materials}
              attached={attached}
              disabled={locked}
              mentorId={mentorId}
              kind={followUp ? "follow_up" : "reply"}
              onPrepare={() => {
                const edited = { letter, target: shownTarget };
                setEditing(edited);
                return save.mutateAsync(edited);
              }}
              onAttach={(m) =>
                edit({
                  ...letter,
                  attachments: [
                    ...letter.attachments.filter(
                      (id) => !attached.some((a) => a.id === id && a.fileName === m.fileName),
                    ),
                    m.id,
                  ],
                })
              }
            />
            <div className="ml-auto flex min-w-0 items-center gap-3">
              {review ? (
                <>
                  <Button variant="quiet" onClick={writing.forget}>
                    保留原文
                  </Button>
                  <Button
                    onClick={() => {
                      writing.forget();
                      rewrite(review.after.bodyMd);
                      factCheck.start();
                    }}
                  >
                    采用修改
                  </Button>
                </>
              ) : (
                <LetterSend
                  buttonRef={sendButton}
                  problems={problems}
                  blocker={blocker}
                  disabled={locked || !style.data || letter.bodyMd.trim() === "" || chosen.isLoading}
                  onSend={() => {
                    const current = { ...letter, attachments: attached.map((m) => m.id) };
                    approve.mutate({ current, known: problems });
                  }}
                />
              )}
            </div>
          </div>
          {discard.error && (
            <FailureNote
              className="text-sm text-destructive"
              lead="未能放弃追问："
              failure={failureOf(discard.error)}
            />
          )}
          {writing.latest?.error && (
            <FailureNote
              className="text-sm text-destructive"
              lead="AI 撰写未能完成："
              failure={failureOf(writing.latest.error)}
            />
          )}
          {error && <SaveFailed what="草稿" error={error} onRetry={retry} />}
          {checks.error && (
            <FailureNote
              className="text-sm text-destructive"
              lead="发送前检查未能完成："
              failure={failureOf(checks.error)}
            />
          )}
          {(chosen.error ?? style.error ?? approveError) && (
            <FailureNote
              className="text-sm text-destructive"
              lead="未能发送："
              failure={failureOf(chosen.error ?? style.error ?? approveError)}
            />
          )}
        </CollapsibleContent>
      </Collapsible>
    </section>
  );
}
