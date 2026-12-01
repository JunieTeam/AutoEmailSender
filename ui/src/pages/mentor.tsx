import { type MutationState, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useRouter, useRouterState } from "@tanstack/react-router";
import { ChevronDown, ChevronLeft, ChevronUp, RotateCcw, Trash2, UserRound } from "lucide-react";
import { BackButton, useBack, useBeforeLeave } from "@/back";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { call, failureOf } from "@/api/call";
import type { MentorDetail } from "@/api/types";
import { useChangedElsewhere } from "@/changed-elsewhere";
import { Confirm } from "@/components/batch-bar";
import { FailureNote } from "@/components/failure";
import { Correspondence } from "@/components/correspondence";
import { fieldsOf, formOf, MentorDialog } from "@/components/mentor-dialog";
import {
  Avatar,
  ContactLabel,
  dropDrafts,
  BASIS_CHANGED,
  ExternalLink,
  Missing,
  placeOf,
  refreshMentors,
} from "@/components/mentor";
import { TagChip, TagPicker, TagSaveError } from "@/components/tags";
import { LIBRARY_STATUS } from "@/components/library";
import { AiIcon } from "@/components/ai-writing";
import { MatchButton } from "@/components/matching";
import { EnrichMentorsDialog } from "@/pages/enrich";
import { Notice } from "@/components/notice";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip } from "@/components/ui/tooltip";
import { day } from "@/format";
import { Loading } from "@/components/loading";
import { pageKey } from "@/page-keys";
import { waitForSaves } from "@/components/letter-composer";
import { mentorPage } from "@/pages/mentors";

/** One mentor: the correspondence in the middle, the profile and match analysis on the right (docs/ui.md#页面). */
export function MentorPage() {
  const { mentorId } = useParams({ from: "/mentors/$mentorId" });
  const query = useQuery({
    queryKey: ["getMentor", mentorId],
    queryFn: () => call("getMentor", { id: mentorId }),
  });
  // In a narrow window the profile replaces the correspondence instead of sitting beside it, as a
  // step of its own that going back undoes (docs/ui.md#交互).
  const router = useRouter();
  const back = useBack();
  const profile = useRouterState({ select: (s) => s.location.state.profile === true });
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // Leaving, also for the next mentor, waits for what was typed here to be saved. One that fails
  // meanwhile keeps the user here, where its letter or note says so; leaving again then goes, and
  // coming back finds the text that failed (docs/development.md#界面).
  const saves = ["saveFirstDraft", "saveReplyDraft", "saveFollowUpDraft", "setMentorNote"].map((op) => [op, mentorId]);
  useBeforeLeave(
    async () => {
      const pending = saves.filter((key) => queryClient.isMutating({ mutationKey: key }) > 0);
      try {
        await Promise.all(pending.map((key) => waitForSaves(queryClient, key)));
        return false;
      } catch {
        return true;
      }
    },
    () => saves.some((key) => queryClient.isMutating({ mutationKey: key }) > 0),
  );
  const trash = useMutation({
    mutationFn: (op: TrashOp) => call(op, { ids: [mentorId] }),
    onSuccess: async (_, op) => {
      if (op === "trashMentors") dropDrafts(queryClient, [mentorId]);
      if (op === "deleteMentors") await navigate({ to: "/mentors/trash", replace: true });
    },
    onSettled: () => refreshMentors(queryClient),
  });
  if (query.isPending) return <Loading />;
  if (query.isError) {
    return (
      <Notice title="导师资料未能加载" failure={failureOf(query.error)}>
        <Link to="/mentors" replace className="mt-4 inline-block text-sm text-brand-text">
          返回导师列表
        </Link>
      </Notice>
    );
  }
  const m = query.data;
  return (
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_340px] compact:grid-cols-1">
      <section className={`flex min-h-0 min-w-0 flex-col ${profile ? "compact:hidden" : ""}`}>
        <Header
          mentor={m}
          onProfile={() => router.history.push(router.history.location.href, { profile: true })}
          onTrash={() => trash.mutate("trashMentors")}
        />
        {(m.trashed || trash.isError) && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-muted px-5 py-2 text-sm phone:px-3">
            {trash.isError ? (
              <FailureNote
                className="grow text-destructive"
                lead={`未能${TRASH_LABEL[trash.variables]}：`}
                failure={failureOf(trash.error)}
              />
            ) : (
              <p className="grow">这位导师在回收站里</p>
            )}
            {m.trashed && (
              <div className="flex gap-1">
                <Button variant="ghost" disabled={trash.isPending} onClick={() => trash.mutate("restoreMentors")}>
                  <RotateCcw strokeWidth={1.6} />
                  恢复
                </Button>
                <Confirm
                  trigger={
                    <Button variant="danger" disabled={trash.isPending}>
                      <Trash2 strokeWidth={1.6} />
                      永久删除
                    </Button>
                  }
                  message={`永久删除${m.name}？这位导师的邮件、往来和匹配结果会一起删除，不能撤销；邮箱里的原信不受影响。`}
                  action="永久删除"
                  side="bottom"
                  onConfirm={() => trash.mutate("deleteMentors")}
                />
              </div>
            )}
          </div>
        )}
        <LibraryNotice mentor={m} />
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <Correspondence key={m.id} mentor={m} />
        </div>
      </section>
      <aside
        className={`flex min-h-0 flex-col gap-[18px] overflow-y-auto px-5 py-[22px] text-sm [&>*]:shrink-0 ${profile ? "" : "compact:hidden"}`}
      >
        <Button
          variant="ghost"
          className="hidden self-start px-2 compact:inline-flex"
          onClick={() => back(() => router.history.replace(router.history.location.href, {}))}
        >
          <ChevronLeft strokeWidth={1.6} />
          返回往来
        </Button>
        <Profile mentor={m} />
        <Section title="标签" action={<TagPicker mentorId={m.id} selected={m.tags} />}>
          {m.tags.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {m.tags.map((t) => (
                <TagChip key={t.id} tag={t} />
              ))}
            </div>
          )}
          <TagSaveError mentorId={m.id} />
        </Section>
        <Analysis mentor={m} />
        {m.papers.length > 0 && (
          <Section title="代表论文">
            <ol className="flex list-decimal flex-col gap-1.5 pl-[1.1em] text-muted-foreground">
              {m.papers.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ol>
          </Section>
        )}
        <Section title="备注">
          <Note key={m.id} id={m.id} />
        </Section>
      </aside>
    </div>
  );
}

type TrashOp = "trashMentors" | "restoreMentors" | "deleteMentors";

const TRASH_LABEL: Record<TrashOp, string> = {
  trashMentors: "移入回收站",
  restoreMentors: "恢复",
  deleteMentors: "永久删除",
};

function Header({
  mentor: m,
  onProfile,
  onTrash,
}: {
  mentor: MentorDetail;
  onProfile: () => void;
  onTrash: () => void;
}) {
  const navigate = useNavigate();
  const main = m.affiliations.at(0);
  return (
    <header className="flex items-center gap-3 border-b border-border px-5 py-3.5 phone:px-3">
      <BackButton up={() => void navigate({ to: "/mentors", replace: true })} />
      <Avatar id={m.id} name={m.name} />
      <div className="min-w-0 grow">
        <h1 className="truncate text-lg font-semibold select-text">
          {m.name}
          {main?.title && <span className="ml-1.5 text-sm font-normal text-muted-foreground">{main.title}</span>}
        </h1>
        {main && placeOf(main) && <p className="truncate text-sm text-muted-foreground">{placeOf(main)}</p>}
      </div>
      <ContactLabel contact={m.contact} className="text-sm phone:hidden" />
      <Button variant="ghost" className="hidden px-3 compact:inline-flex" onClick={onProfile}>
        <UserRound strokeWidth={1.6} />
        资料
      </Button>
      {!m.trashed && (
        <Confirm
          trigger={
            <Button variant="ghost" size="icon" aria-label="移入回收站">
              <Trash2 strokeWidth={1.6} />
            </Button>
          }
          message={`把${m.name}移入回收站？未发出的邮件会取消，恢复后也不会恢复。`}
          action="移入回收站"
          side="bottom"
          onConfirm={onTrash}
        />
      )}
      <Neighbours id={m.id} />
    </header>
  );
}

/**
 * docs/ui.md#交互: opened from the mentor list, the mentors before and after this one there, by its
 * filters and order, across its pages. Moving to one is no step to go back over.
 */
function Neighbours({ id }: { id: number }) {
  const list = useRouterState({ select: (s) => s.location.state.list });
  const page = list?.page ?? 1;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const router = useRouter();
  // One move at a time, also between key presses that come before React re-renders.
  const moving = useRef(false);
  const here = useQuery({ ...mentorPage(list ?? {}), enabled: list !== undefined });
  const ids = here.data?.mentors.map((m) => m.id) ?? [];
  const index = ids.indexOf(id);
  // Where it stood: once it leaves the list, say trashed or written to under "未联系", the mentors
  // either side of that place are still the ones before and after it.
  const [place, setPlace] = useState<{ id: number; index: number } | null>(null);
  if (index >= 0 && (place?.id !== id || place.index !== index)) setPlace({ id, index });
  const left = index < 0 && place?.id === id ? place.index : undefined;
  // Where the mentors before and after it stand on this page; past either end, on the next page.
  const prev = index >= 0 ? index - 1 : left === undefined ? undefined : left - 1;
  const next = index >= 0 ? index + 1 : left;
  const step = useMutation({
    mutationFn: async (delta: 1 | -1) => {
      const at = delta > 0 ? next : prev;
      if (!list || at === undefined || moving.current) return;
      moving.current = true;
      try {
        const from = router.history.location.state.__TSR_key;
        let to = ids[at];
        let shown = list;
        // At either end of the page, on to the next or previous page of the list.
        if (at < 0 || at >= ids.length) {
          shown = { ...list, page: page + delta > 1 ? page + delta : undefined };
          const other = await queryClient.fetchQuery(mentorPage(shown));
          to = (delta > 0 ? other.mentors.at(0) : other.mentors.at(-1))?.id;
        }
        // Not once the user has gone elsewhere, or opened a dialog, while that page was read. Not
        // awaited: a move held back by a save that failed never settles, and the buttons stay usable.
        if (to !== undefined && router.history.location.state.__TSR_key === from)
          void navigate({ to: "/mentors/$mentorId", params: { mentorId: to }, replace: true, state: { list: shown } });
      } finally {
        moving.current = false;
      }
    },
  });
  const listed = list !== undefined && (index >= 0 || left !== undefined);
  const before = prev !== undefined && (prev >= 0 || page > 1);
  const after = next !== undefined && (next < ids.length || page * 50 < (here.data?.total ?? 0));
  useEffect(() => {
    function key(e: KeyboardEvent) {
      const pressed = pageKey(e);
      if (step.isPending || !((pressed === "j" && after) || (pressed === "k" && before))) return;
      e.preventDefault();
      step.mutate(pressed === "j" ? 1 : -1);
    }
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  });
  if (!listed) return null;
  return (
    <div className="flex items-center phone:hidden">
      {step.error && (
        <FailureNote className="mr-2 text-sm text-destructive" lead="未能切换：" failure={failureOf(step.error)} />
      )}
      <Tooltip content="上一位（K）">
        <Button
          variant="ghost"
          size="icon"
          aria-label="上一位"
          disabled={!before || step.isPending}
          onClick={() => step.mutate(-1)}
        >
          <ChevronUp strokeWidth={1.6} />
        </Button>
      </Tooltip>
      <Tooltip content="下一位（J）">
        <Button
          variant="ghost"
          size="icon"
          aria-label="下一位"
          disabled={!after || step.isPending}
          onClick={() => step.mutate(1)}
        >
          <ChevronDown strokeWidth={1.6} />
        </Button>
      </Tooltip>
    </div>
  );
}

function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex h-5 items-center justify-between">
        <h2 className="font-medium text-muted-foreground">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

function Profile({ mentor: m }: { mentor: MentorDetail }) {
  const queryClient = useQueryClient();
  // The mentor as the edit began; the core refuses the edit if it has changed since.
  const [editing, setEditing] = useState<MentorDetail | null>(null);
  const [enriching, setEnriching] = useState(false);
  const actions = (
    <div className="flex gap-1">
      {!m.trashed && (
        <Button
          variant="quiet"
          size="sm"
          className="text-muted-foreground hover:text-foreground"
          onClick={() => setEnriching(true)}
        >
          <AiIcon />
          补全资料
        </Button>
      )}
      <Button
        variant="quiet"
        size="sm"
        className="text-muted-foreground hover:text-foreground"
        onClick={() => setEditing(m)}
      >
        编辑
      </Button>
    </div>
  );
  return (
    <Section title="资料" action={actions}>
      {enriching && <EnrichMentorsDialog ids={[m.id]} onClose={() => setEnriching(false)} />}
      {editing && (
        <MentorDialog
          title="编辑资料"
          action="保存"
          initial={formOf(editing)}
          save={(form) =>
            call("updateMentor", { id: editing.id, before: fieldsOf(editing), ...form }).catch(
              async (error: unknown) => {
                // Opening again starts from what the mentor has now, so the error waits for it.
                await queryClient.invalidateQueries({ queryKey: ["getMentor", editing.id] });
                throw error;
              },
            )
          }
          onSaved={async (saved) => {
            // A load still under way may have read the mentor before this save.
            await queryClient.cancelQueries({ queryKey: ["getMentor", m.id] });
            queryClient.setQueryData(["getMentor", m.id], saved);
            // An edited profile may now agree with a library update, which then no longer waits.
            for (const queryKey of [["listMentors"], ["listLibraryUpdates"], ["libraryUpdateCount"]])
              void queryClient.invalidateQueries({ queryKey });
            setEditing(null);
          }}
          onClose={() => setEditing(null)}
        />
      )}
      <dl className="grid grid-cols-[52px_minmax(0,1fr)] gap-x-3 gap-y-2 [&_dd]:wrap-anywhere [&_dt]:text-muted-foreground">
        {m.aliases.length > 0 && (
          <>
            <dt>别名</dt>
            <dd>{m.aliases.join("、")}</dd>
          </>
        )}
        <dt>邮箱</dt>
        <dd>
          {m.emails.length === 0 && <Missing>未填写</Missing>}
          {m.emails.map((email, i) => (
            <div key={email}>
              {email}
              {i === 0 && m.emails.length > 1 && <span className="ml-1.5 text-sm text-muted-foreground">发信</span>}
            </div>
          ))}
        </dd>
        <SendingMailbox mentor={m} />
        {/* The main one heads the page. */}
        {m.affiliations.length > 1 && (
          <>
            <dt>单位</dt>
            <dd>
              {m.affiliations.map((a) => (
                <div key={JSON.stringify(a)}>{[placeOf(a), a.title].filter(Boolean).join("，")}</div>
              ))}
            </dd>
          </>
        )}
        {/* docs/ui.md#风格: only what writing to the mentor needs is said to be missing. */}
        {m.homepages.length > 0 && (
          <>
            <dt>主页</dt>
            <dd>
              {m.homepages.map((url) => (
                <div key={url}>
                  <ExternalLink url={url} />
                </div>
              ))}
            </dd>
          </>
        )}
        <dt>研究方向</dt>
        <dd>{m.research ?? <Missing>未填写</Missing>}</dd>
        {m.sourceUrl && (
          <>
            <dt>来源</dt>
            <dd>
              <ExternalLink url={m.sourceUrl} />
            </dd>
          </>
        )}
      </dl>
      {m.library.length > 0 && <p className="mt-2 text-xs text-muted-foreground">{libraryNote(m)}</p>}
    </Section>
  );
}

function libraryNote(m: MentorDetail): string {
  const verified = Math.max(...m.library.map((r) => r.verifiedAt ?? 0));
  return verified > 0 ? `来自导师库，核实于 ${day(verified)}` : "来自导师库";
}

/** What the library says of a mentor no longer there to write to; a merged mentor may have several records. */
function LibraryNotice({ mentor: m }: { mentor: MentorDetail }) {
  const status = (["deceased", "departed", "retired"] as const).find((s) => m.library.some((r) => r.status === s));
  const removed = m.library.length > 0 && m.library.every((r) => r.status === "removed");
  if (!status && !removed) return null;
  return (
    <p className="bg-muted px-5 py-2 text-sm phone:px-3">
      {status ? `导师库标注这位导师${LIBRARY_STATUS[status]}` : "导师库已撤下这位导师的资料，以后不再更新"}
    </p>
  );
}

/** docs/ui.md#交互: which of the user's mailboxes writes to this mentor, once there is a choice. */
function SendingMailbox({ mentor: m }: { mentor: MentorDetail }) {
  const queryClient = useQueryClient();
  const mailboxes = useQuery({ queryKey: ["listMailboxes"], queryFn: () => call("listMailboxes", {}) });
  const saveKey = ["setMentorMailbox", m.id];
  const save = useMutation({
    mutationKey: saveKey,
    mutationFn: (mailboxId: number | null) => call("setMentorMailbox", { id: m.id, mailboxId }),
    // By the saved mentor: the page may show another one by the time it lands.
    onSuccess: async (saved) => {
      await queryClient.cancelQueries({ queryKey: ["getMentor", saved.id] });
      queryClient.setQueryData(["getMentor", saved.id], saved);
    },
    // The mailbox may have been deleted since the list was loaded.
    onError: () => queryClient.invalidateQueries({ queryKey: ["listMailboxes"] }),
  });
  // A slower earlier save must not land after a later one, even one made after leaving and coming back.
  const saving = useMutationState({ filters: { mutationKey: saveKey, status: "pending" } }).length > 0;
  const choosing = mailboxes.data !== undefined && mailboxes.data.length > 1;
  // A save error stays even when that deletion leaves a single mailbox.
  const error = mailboxes.error ?? save.error;
  if (!choosing && !error) return null;
  return (
    <>
      <dt>发件邮箱</dt>
      <dd>
        {choosing && (
          <Select
            aria-label="发件邮箱"
            value={m.mailboxId}
            disabled={saving}
            options={[[null, "自动"], ...mailboxes.data.map((b) => [b.id, b.address] as const)]}
            onChange={(mailboxId) => save.mutate(mailboxId)}
          />
        )}
        {/* Said once it is changed, not beforehand under every contacted mentor. */}
        {choosing && save.isSuccess && m.contact.status !== "none" && (
          <p className="mt-1 text-xs text-muted-foreground">已更换，导师之后看到的发件地址会随之改变</p>
        )}
        {error && <FailureNote className="mt-1 text-xs text-destructive" failure={failureOf(error)} />}
      </dd>
    </>
  );
}

function Analysis({ mentor: m }: { mentor: MentorDetail }) {
  const { result: a, state } = m.analysis;
  return (
    <>
      <Section title="匹配度">
        {a ? (
          <>
            <p className="text-[32px] leading-none font-semibold">
              {a.score}
              <span className="ml-1 text-sm font-normal text-muted-foreground">分</span>
            </p>
            <p className="mt-2 text-xs text-muted-foreground wrap-anywhere">
              {day(a.matchedAt)}分析 · {a.model}
            </p>
            {a.basisChanged && <p className="mt-2 text-muted-foreground">{BASIS_CHANGED}</p>}
            <p className="mt-2.5 text-muted-foreground select-text">{a.reason}</p>
          </>
        ) : (
          // The button below says as much, and why it cannot run yet.
          m.trashed && <Missing>未分析</Missing>
        )}
        {state?.state === "failed" && (
          <FailureNote failure={state.error} lead="分析失败：" className="mt-2 text-warning" />
        )}
        {(state?.state === "queued" || state?.state === "running") && (
          <p className="mt-2 text-muted-foreground">{state.state === "queued" ? "排队中" : "分析中"}</p>
        )}
        {!m.trashed && (
          <div className="mt-3">
            <MatchButton mentor={m} />
          </div>
        )}
      </Section>
      {a && (
        <>
          <Points title="契合方向" items={a.directions} />
          <Points title="建议强调" items={a.highlights} />
          <Points title="风险" items={a.risks} marker="marker:text-warning" />
        </>
      )}
    </>
  );
}

function Points({ title, items, marker = "" }: { title: string; items: string[]; marker?: string }) {
  if (items.length === 0) return null;
  return (
    <Section title={title}>
      <ul className={`flex list-disc flex-col gap-1.5 pl-[1.1em] select-text ${marker}`}>
        {items.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
    </Section>
  );
}

/**
 * Saves as the user types. One mentor's saves run one at a time and outlive this page, so the last
 * text wins even after leaving and coming back quickly, and an unsaved note is shown again on return.
 */
function Note({ id }: { id: number }) {
  const queryClient = useQueryClient();
  const note = useQuery({
    queryKey: ["getMentor", id],
    queryFn: () => call("getMentor", { id }),
    select: (m) => m.note,
  }).data;
  const mutationKey = ["setMentorNote", id];
  const save = useMutation({
    mutationKey,
    scope: { id: `setMentorNote:${id}` },
    mutationFn: (text: string) => call("setMentorNote", { id, note: text }),
    // The page may be opened again from the cache before it reloads. A load still under way may
    // have read the note before this save, so it must not land afterwards.
    onSuccess: async (stored) => {
      await queryClient.cancelQueries({ queryKey: ["getMentor", id] });
      queryClient.setQueryData<MentorDetail>(["getMentor", id], (m) => m && { ...m, note: stored });
    },
  });
  const last = useMutationState<MutationState<string | null, Error, string>>({
    filters: { mutationKey },
    select: (m) => m.state,
  }).at(-1);
  const [text, setText] = useState(() => (last && last.status !== "success" ? (last.variables ?? "") : (note ?? "")));
  // Written elsewhere, such as by an Agent or an import: shown as it is now.
  const changed = useChangedElsewhere(note, last, (a, b) => a === b);
  if (changed !== undefined) setText(changed ?? "");
  return (
    <>
      <Textarea
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          save.mutate(e.target.value);
        }}
        aria-label="备注"
        placeholder="仅自己可见"
      />
      {last?.status === "error" && (
        <FailureNote className="mt-1.5 text-destructive" lead="备注未能保存：" failure={failureOf(last.error)} />
      )}
    </>
  );
}
