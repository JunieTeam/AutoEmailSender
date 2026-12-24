import {
  keepPreviousData,
  skipToken,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { FileText, ChevronDown } from "lucide-react";
import { useEffect, useEffectEvent, useState } from "react";
import { call, failureOf, UiError } from "@/api/call";
import { callQuery } from "@/api/query";
import { FailureNote } from "@/components/failure";
import type {
  FilledTemplate,
  FirstDraft,
  FirstDraftEdit,
  FirstEmail,
  Letter,
  Material,
  MentorDetail,
  Problem,
  TemplateSummary,
} from "@/api/types";
import { useChangedElsewhere } from "@/changed-elsewhere";
import { AiButton, FactCheckStatus, Rewrite, useFactCheck, useWriting } from "@/components/ai-writing";
import {
  AttachMenu,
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
import { LetterDifference, SaveConflict, SaveFailed } from "@/components/autosave";
import { Attachments } from "@/components/attachments";
import { LazyLetterEditor } from "@/components/lazy-letter-editor";
import { dropDrafts } from "@/components/mentor";
import { usePlaceholders } from "@/components/template-dialog";
import { refresh } from "@/query-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MENU_ITEM, Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { DateTimeDialog } from "@/components/schedule";
import { letterHtml, letterText } from "@/letter";

/** Writing the first email to a mentor on their page (docs/ui.md#写信和往来). */
export function FirstLetter({ mentor }: { mentor: MentorDetail }) {
  const mentorId = mentor.id;
  const draft = useQuery({
    queryKey: ["getFirstDraft", mentorId],
    queryFn: () => call("getFirstDraft", { id: mentorId }),
  });
  const placeholders = usePlaceholders();
  const materials = useQuery(callQuery("listMaterials"));
  const error = draft.error ?? placeholders.error ?? materials.error;
  if (error) return <LoadFailed error={error} />;
  return (
    draft.isSuccess &&
    placeholders.data &&
    materials.data && (
      <Composer
        key={mentorId}
        mentor={mentor}
        draft={draft.data}
        placeholders={placeholders.data}
        materials={materials.data}
      />
    )
  );
}

function edited(mentorId: number, draft: FirstDraft | null): FirstDraftEdit {
  return {
    mentorId,
    subject: draft?.subject ?? "",
    bodyMd: draft?.bodyMd ?? "",
    attachments: draft?.attachments ?? [],
  };
}

function LoadFailed({ error }: { error: Error }) {
  return (
    <FailureNote className="px-5 py-4 text-sm text-destructive" lead="草稿未能加载：" failure={failureOf(error)} />
  );
}

/**
 * Saves as the user types. Saves run one at a time and outlive this page, so the last text wins
 * even after leaving and coming back quickly, and unsaved text is shown again on return.
 */
function Composer({
  mentor,
  draft,
  placeholders,
  materials,
}: {
  mentor: MentorDetail;
  draft: FirstDraft | null;
  placeholders: string[];
  materials: Material[];
}) {
  const mentorId = mentor.id;
  const queryClient = useQueryClient();
  const { save, last, scope, flush, conflict, error, retry, keep, drop } = useDraftSave<
    FirstDraftEdit,
    FirstDraft | null
  >("saveFirstDraft", "getFirstDraft", mentorId, (d, before) => call("saveFirstDraft", { ...d, before }), {
    stored: storedLetter,
    edited: storedLetter,
  });
  const restored = last?.status !== "success" ? last?.variables : undefined;
  // Started without a draft, the letter is the default template filled in for the mentor, and
  // follows their details as they are edited until the user changes the letter.
  const [blank] = useState(!restored && draft === null);
  const [touched, setTouched] = useState(!blank);
  const { name, research } = mentor;
  const main = mentor.affiliations.at(0);
  const prefill = useQuery({
    queryKey: ["applyDefaultTemplate", mentorId, name, main, research],
    queryFn: blank ? () => call("applyDefaultTemplate", { id: mentorId }) : skipToken,
    placeholderData: keepPreviousData,
    gcTime: 0,
  });
  const [letterState, setLetter] = useState<FirstDraftEdit>(
    () =>
      restored ??
      (draft
        ? edited(mentorId, draft)
        : { mentorId, subject: "", bodyMd: "", attachments: attachedByDefault(materials) }),
  );
  // The editor reads its text when mounted, so a template applied or a fix mounts a new one.
  const [body, setBody] = useState({ version: 0, markdown: letterState.bodyMd });
  const [shown, setShown] = useState<FilledTemplate | null>();
  if (!touched && prefill.data !== undefined && prefill.data !== shown) {
    setShown(prefill.data);
    setLetter({ ...letterState, subject: prefill.data?.subject ?? "", bodyMd: prefill.data?.bodyMd ?? "" });
    setBody({ version: body.version + 1, markdown: prefill.data?.bodyMd ?? "" });
  }
  const { data: stored, isFetching: reading } = useQuery({
    queryKey: ["getFirstDraft", mentorId],
    queryFn: () => call("getFirstDraft", { id: mentorId }),
  });
  const approveKey = ["approveFirstEmail", mentorId];
  // An approval still waiting for the saves before it holds the letter even after leaving and coming
  // back, so that no second email can be written and approved meanwhile.
  const approving = useMutationState({ filters: { mutationKey: approveKey, status: "pending" } }).length > 0;
  // Approving takes the draft, which the letter on its way out goes on showing.
  const changed = useChangedElsewhere(approving ? undefined : stored, last, sameLetter);
  if (changed !== undefined) take(changed);
  function take(d: FirstDraft | null) {
    const next = edited(mentorId, d);
    setTouched(true);
    setLetter(next);
    if (next.bodyMd !== body.markdown) setBody({ version: body.version + 1, markdown: next.bodyMd });
  }
  // A material deleted since the draft was read is attached no more.
  const attached = materials.filter((m) => letterState.attachments.includes(m.id));
  const letter = { ...letterState, attachments: attached.map((m) => m.id) };
  const writing = useWriting(mentorId);
  const asked = writing.latest?.variables;
  const busy = writing.latest?.status === "pending";
  const drafting = asked !== undefined && !isWritten(asked);
  const answer = writing.latest?.status === "success" ? writing.latest.data : undefined;
  // A draft goes straight into the letter, even one that came back while the page was left, unless
  // the user has since written something; otherwise it is compared with what replacing would change.
  const fills = drafting && (!touched || !isWritten(letter));
  const review = answer && !fills ? { before: letter, after: answer } : undefined;
  const factCheck = useFactCheck(["getFirstDraft", mentorId], flush);
  const fill = useEffectEvent((drafted: Letter) => {
    writing.forget();
    rewrite({ ...letter, ...drafted });
    factCheck.start();
  });
  useEffect(() => {
    if (answer && fills) fill(answer);
  }, [answer, fills]);
  const style = useQuery(callQuery("getLetterStyle"));
  const mailboxes = useQuery(callQuery("listMailboxes"));
  const address = mentor.emails.at(0);
  const checks = useLetterChecks(
    // The names too, which the check reads from the mentor, so that one edited is checked anew.
    ["checkFirstDraft", letter, mentor.name, mentor.aliases, mentor.contact],
    () => call("checkFirstDraft", letter),
    last?.status === "pending",
    address,
  );
  const { problems } = checks;
  const approve = useMutation({
    mutationKey: approveKey,
    scope,
    mutationFn: async ({ email, known }: { email: FirstEmail; known: Problem[] }) => {
      const saved = queryClient.getQueryData<FirstDraft | null>(["getFirstDraft", mentorId]);
      if (!saved || saved.subject !== email.subject.trim() || saved.bodyMd !== email.bodyMd)
        throw new UiError("草稿未能保存，请修改后重试");
      await checks.recheck(known);
      return call("approveFirstEmail", email);
    },
    onSuccess: async () => {
      // The correspondence takes this composer's place before the draft goes.
      await refresh();
      dropDrafts(queryClient, [mentorId], "first");
      setScheduleOpen(false);
    },
  });
  const sending = approving || approve.isSuccess;
  const uploading = useUploading(mentorId);
  const locked = sending || busy || uploading || review !== undefined || conflict;
  function edit(next: FirstDraftEdit) {
    // What went wrong the last time is of no more use.
    if (writing.latest?.status === "error") writing.forget();
    setTouched(true);
    setLetter(next);
    save.mutate(next);
  }
  function rewrite(next: FirstDraftEdit) {
    edit(next);
    setBody({ version: body.version + 1, markdown: next.bodyMd });
  }
  const blocker = sendBlocker(address, mailboxes.data);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  function send(plannedAt: number | null = null) {
    if (style.data) {
      save.mutate(letter);
      const [html, text] = [letterHtml(letter.bodyMd, style.data), letterText(letter.bodyMd)];
      approve.mutate({ email: { ...letter, plannedAt, html, text }, known: problems });
    }
  }
  // Only a first fill that failed holds the letter back; a later one keeps what was filled, and a
  // letter written meanwhile, such as by AI, needs none.
  if (!touched && shown === undefined) return prefill.error && <LoadFailed error={prefill.error} />;
  return (
    <div className="flex flex-col gap-2 border-t border-border px-5 py-4 phone:px-3">
      {conflict && (
        <SaveConflict
          what="这封信"
          onKeep={keep}
          onTake={() => {
            drop();
            take(stored ?? null);
          }}
        >
          {!reading && (
            <LetterDifference here={letter} there={edited(mentorId, stored ?? null)} materials={materials} />
          )}
        </SaveConflict>
      )}
      {review && <Rewrite {...review} />}
      {/* Hidden rather than gone while a rewrite is compared: the editor holds the text typed. */}
      <div className={review ? "hidden" : "flex flex-col gap-2"}>
        <Input
          aria-label="主题"
          placeholder="主题"
          autoComplete="off"
          value={letter.subject}
          disabled={locked}
          onChange={(e) => edit({ ...letter, subject: e.target.value })}
        />
        <LazyLetterEditor
          key={body.version}
          id={`first-letter-${mentorId}`}
          markdown={body.markdown}
          placeholders={placeholders}
          unfilled
          quotes={quotes(problems)}
          disabled={locked}
          onChange={(bodyMd) => edit({ ...letter, bodyMd })}
        />
      </div>
      <Attachments
        files={attached}
        onRemove={
          locked ? undefined : (m) => edit({ ...letter, attachments: letter.attachments.filter((id) => id !== m.id) })
        }
      />
      {!review && (
        <LetterProblems
          problems={problems}
          locked={locked}
          onSalutation={(salutation) => rewrite({ ...letter, bodyMd: `${salutation}\n\n${letter.bodyMd}` })}
        />
      )}
      {!review && <FactCheckStatus check={factCheck} stored={draft?.factCheck} />}
      {checks.error && (
        <FailureNote
          className="text-sm text-destructive"
          lead="发送前检查未能完成："
          failure={failureOf(checks.error)}
        />
      )}
      {!touched && prefill.error && (
        <FailureNote
          className="text-sm text-destructive"
          lead="未能按修改后的导师资料重新填写，现在仍是修改前的内容："
          failure={failureOf(prefill.error)}
        />
      )}
      {writing.latest?.status === "error" && (
        <FailureNote
          className="text-sm text-destructive"
          lead={`${drafting ? "AI 起草" : "AI 改写"}未能完成：`}
          failure={failureOf(writing.latest.error)}
        />
      )}
      <div className="flex flex-wrap items-center gap-2">
        {busy ? (
          <>
            <Button variant="quiet" onClick={writing.forget}>
              取消
            </Button>
            <p className="text-sm text-muted-foreground">{drafting ? "AI 正在起草…" : "AI 正在改写…"}</p>
          </>
        ) : (
          <AiButton blank={!isWritten(letter)} disabled={locked} onWrite={() => writing.start(letter)} />
        )}
        <TemplateMenu
          mentorId={mentorId}
          disabled={locked}
          written={isWritten(letter)}
          onApply={(filled) => rewrite({ ...letter, ...filled })}
        />
        <AttachMenu
          materials={materials}
          attached={attached}
          disabled={locked}
          mentorId={mentorId}
          kind="first"
          onPrepare={() => {
            setTouched(true);
            return save.mutateAsync(letter);
          }}
          onUploaded={() => {
            const current = queryClient.getQueryData<FirstDraft | null>(["getFirstDraft", mentorId]);
            if (current) {
              setLetter({
                mentorId,
                subject: current.subject ?? "",
                bodyMd: current.bodyMd ?? "",
                attachments: current.attachments,
              });
              if (current.bodyMd !== letter.bodyMd)
                setBody({ version: body.version + 1, markdown: current.bodyMd ?? "" });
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
        {error && <SaveFailed what="草稿" error={error} onRetry={retry} />}
        <div className="ml-auto flex items-center gap-3">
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
            <>
              <LetterSend
                blocker={blocker}
                problems={problems}
                onSend={() => send()}
                disabled={
                  locked ||
                  !style.data ||
                  !mailboxes.data ||
                  letter.subject.trim() === "" ||
                  letter.bodyMd.trim() === ""
                }
              />
              <Popover>
                <PopoverTrigger
                  render={
                    <Button
                      size="icon"
                      aria-label="更多发送方式"
                      disabled={
                        locked ||
                        !!blocker ||
                        !style.data ||
                        !mailboxes.data ||
                        !letter.subject.trim() ||
                        !letter.bodyMd.trim()
                      }
                    />
                  }
                >
                  <ChevronDown />
                </PopoverTrigger>
                <PopoverContent align="end">
                  <button className={MENU_ITEM} onClick={() => setScheduleOpen(true)}>
                    定时发送…
                  </button>
                </PopoverContent>
              </Popover>
            </>
          )}
        </div>
      </div>
      {scheduleOpen && (
        <DateTimeDialog
          title="定时发送"
          problems={problems.length}
          pending={approving}
          error={approve.error}
          onClose={() => setScheduleOpen(false)}
          onConfirm={(at) => send(at)}
        />
      )}
      {(style.error ?? mailboxes.error ?? approve.error) && (
        <FailureNote
          className="text-sm text-destructive"
          lead="未能发送："
          failure={failureOf(style.error ?? mailboxes.error ?? approve.error)}
        />
      )}
    </div>
  );
}

/** Whether there is anything in the subject or body; a blank letter is drafted rather than rewritten. */
function isWritten(letter: { subject: string; bodyMd: string }): boolean {
  return letter.subject.trim() !== "" || letter.bodyMd.trim() !== "";
}

/** The materials the user attaches by default, one of each name as an email takes. */
function attachedByDefault(materials: Material[]): number[] {
  const chosen = materials.filter((m) => m.attachByDefault);
  return chosen.filter((m, i) => chosen.findIndex((c) => c.fileName === m.fileName) === i).map((m) => m.id);
}

/** Lists the templates; a letter already written is replaced only once confirmed. */
export function TemplateMenu({
  mentorId,
  disabled,
  written,
  onApply,
  bodyOnly = false,
}: {
  mentorId: number;
  disabled: boolean;
  written: boolean;
  bodyOnly?: boolean;
  onApply: (filled: { subject: string; bodyMd: string }) => void;
}) {
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<TemplateSummary | null>(null);
  const templates = useQuery({ ...callQuery("listTemplates"), enabled: open });
  const apply = useMutation({
    mutationFn: (t: TemplateSummary) => call("applyTemplate", { templateId: t.id, mentorId }),
  });
  // Closing the menu or canceling resets the mutation, so a template still on its way is not applied.
  function fill(t: TemplateSummary) {
    apply.mutate(t, {
      onSuccess: (filled) => {
        setOpen(false);
        onApply(filled);
      },
    });
  }
  function choose(t: TemplateSummary) {
    if (written) setChosen(t);
    else fill(t);
  }
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setChosen(null);
        apply.reset();
      }}
    >
      <PopoverTrigger render={<Button type="button" variant="ghost" className="px-2.5" disabled={disabled} />}>
        <FileText strokeWidth={1.8} />
        使用模板
      </PopoverTrigger>
      <PopoverContent align="start" className="flex flex-col">
        {chosen ? (
          <div className="p-1.5">
            <p>
              用“{chosen.name}”替换现在写的{bodyOnly ? "正文" : "主题和正文"}？
            </p>
            <div className="mt-3 flex justify-end gap-2">
              <Button
                variant="quiet"
                onClick={() => {
                  setChosen(null);
                  apply.reset();
                }}
              >
                取消
              </Button>
              <Button disabled={apply.isPending} onClick={() => fill(chosen)}>
                替换
              </Button>
            </div>
          </div>
        ) : templates.data?.length === 0 ? (
          <p className="p-1.5 text-sm text-muted-foreground">
            尚未添加模板，可在
            <Link to="/settings/templates" className="link">
              设置 › 个人 › 模板
            </Link>
            里添加
          </p>
        ) : (
          templates.data?.map((t) => (
            <button
              key={t.id}
              type="button"
              disabled={apply.isPending}
              className="flex flex-col rounded-md px-3 py-2 text-left hover:bg-muted"
              onClick={() => choose(t)}
            >
              <span className="truncate">{t.name}</span>
              <span className="truncate text-sm text-muted-foreground">{t.subject}</span>
            </button>
          ))
        )}
        {(templates.error ?? apply.error) && (
          <FailureNote className="p-1.5 text-sm text-destructive" failure={failureOf(templates.error ?? apply.error)} />
        )}
      </PopoverContent>
    </Popover>
  );
}
