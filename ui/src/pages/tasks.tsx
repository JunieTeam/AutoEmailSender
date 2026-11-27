import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch, useParams, useRouter } from "@tanstack/react-router";
import { useEffect, useRef, useState, type RefObject } from "react";
import { ListChecks, Mail, MoreHorizontal, SearchX } from "lucide-react";
import { BackButton, openSection, useBeforeLeave } from "@/back";
import { call, failureOf } from "@/api/call";
import { refreshTasks } from "@/components/task-cache";
import { FailureNote } from "@/components/failure";
import type {
  DraftFilter,
  DraftPage,
  DraftState,
  DraftSummary,
  Failure,
  PlanColumn,
  Progress,
  TaskState,
  TaskSummary,
  NewTask,
} from "@/api/types";
import { cn } from "cn";
import { ModelAction } from "@/components/ai-writing";
import { Confirm } from "@/components/batch-bar";
import { CloudSendDialog } from "@/components/cloud-send";
import { CreateTaskDialog } from "@/components/create-task";
import { TaskLetter } from "@/components/task-letter";
import { dropFactChecks } from "@/components/ai-writing";
import { type ComposerHandle, waitForSaves } from "@/components/letter-composer";
import { Avatar } from "@/components/mentor";
import { Pager, pageParam } from "@/components/mentor-table";
import { Notice } from "@/components/notice";
import { usePlaceholders } from "@/components/template-dialog";
import { Button, buttonVariants } from "@/components/ui/button";
import { useKeptScroll } from "@/kept-scroll";
import { StatusLabel, type Tone } from "@/components/ui/status-dot";
import { Segments } from "@/components/ui/segments";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { Select } from "@/components/ui/select";
import { COMPACT } from "@/layout";
import { pageKey } from "@/page-keys";
import { MENU_ITEM, Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip } from "@/components/ui/tooltip";
import { SendingPlan } from "@/components/sending-plan";
import { ChangeSchedule, ScheduleActions, scheduleText, scheduledAt } from "@/components/schedule";
import { day } from "@/format";
import { letterHtml, letterText } from "@/letter";
import { Loading } from "@/components/loading";
import { Tabs } from "@/components/tabs";

export function tasksSearch(s: Record<string, unknown>): {
  page?: number;
  tab?: "plan";
  column?: PlanColumn;
  pending?: number;
  upcoming?: number;
  history?: number;
} {
  return {
    page: pageParam(s.page),
    tab: s.tab === "plan" ? "plan" : undefined,
    column: s.column === "upcoming" || s.column === "history" ? s.column : undefined,
    pending: pageParam(s.pending),
    upcoming: pageParam(s.upcoming),
    history: pageParam(s.history),
  };
}
export function taskSearch(s: Record<string, unknown>): { email?: number; page?: number; filter?: DraftFilter } {
  return {
    email: typeof s.email === "number" && Number.isSafeInteger(s.email) && s.email > 0 ? s.email : undefined,
    page: pageParam(s.page),
    filter:
      s.filter === "review" || s.filter === "problems" || s.filter === "generation_failed" || s.filter === "approved"
        ? s.filter
        : undefined,
  };
}
const SEGMENTS: [keyof Progress, string, string][] = [
  ["generating", "生成中", "bg-info"],
  ["review", "待审核", "bg-faint"],
  ["generationFailed", "生成失败", "bg-destructive"],
  ["approved", "待发送", "bg-warning"],
  ["sent", "已发出", "bg-success"],
  ["failed", "发送失败", "bg-destructive"],
  ["canceled", "已取消", "bg-input"],
];
/** The task's letters, each in one of the segments: `cloud` is part of `approved`. */
const letterCount = (progress: Progress) => SEGMENTS.reduce((n, [k]) => n + progress[k], 0);
function ProgressBar({ progress, labels = false }: { progress: Progress; labels?: boolean }) {
  return (
    <div className="min-w-0">
      {/* docs/ui.md#图表: parts apart by a 2px gap of the page's colour, shares of the room left, a few letters still in sight. */}
      <div
        className="flex h-2.5 gap-0.5 overflow-hidden rounded-full"
        aria-label={SEGMENTS.map(([k, label]) => `${label} ${progress[k]} 封`).join("，")}
      >
        {SEGMENTS.map(
          ([k, label, color]) =>
            progress[k] > 0 && (
              <Tooltip key={k} content={`${label} ${progress[k]} 封`}>
                <div
                  className={`${color} min-w-1 basis-0 transition-[flex-grow] duration-240`}
                  style={{ flexGrow: progress[k] }}
                />
              </Tooltip>
            ),
        )}
      </div>
      {labels && (
        <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
          {SEGMENTS.map(
            ([k, label, color]) =>
              progress[k] > 0 && (
                <span key={k} className="flex items-center gap-1">
                  <span className={`size-1.5 rounded-full ${color}`} />
                  {label} {progress[k]}
                </span>
              ),
          )}
        </div>
      )}
    </div>
  );
}
const TASK_STATE: Record<TaskState, [string, Tone]> = {
  active: ["进行中", "info"],
  paused: ["已暂停", "warning"],
  stopped: ["已停止", "faint"],
  completed: ["已完成", "success"],
};

function TaskStatus({ state, className }: { state: TaskState; className?: string }) {
  const [label, tone] = TASK_STATE[state];
  return <StatusLabel tone={tone} label={label} className={cn("text-sm text-muted-foreground", className)} />;
}
export function TasksPage() {
  const search = useSearch({ from: "/tasks" });
  const navigate = useNavigate({ from: "/tasks" });
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="px-7 pt-6 pb-5 phone:px-4">
        <div className="flex items-center gap-1">
          <BackButton className="-ml-2 hidden phone:inline-flex" />
          <h1 className="text-2xl font-semibold">任务</h1>
        </div>
        <p className="mt-1 text-sm text-muted-foreground">审核邮件草稿，批准后依次发出</p>
      </header>
      <div className="mb-4 px-7 phone:px-4">
        <Segments
          label="任务页面"
          value={search.tab}
          options={[
            [undefined, "任务"],
            ["plan", "发送计划"],
          ]}
          onChange={(tab) => void navigate({ search: (s) => ({ ...s, tab }), replace: true })}
        />
      </div>
      <Tabs shown={search.tab}>{(tab) => (tab === "plan" ? <SendingPlan /> : <TaskList />)}</Tabs>
    </div>
  );
}

function TaskList() {
  const search = useSearch({ from: "/tasks" });
  const navigate = useNavigate({ from: "/tasks" });
  const page = search.page ?? 1;
  const query = useQuery({
    queryKey: ["listTasks", page],
    queryFn: () => call("listTasks", { page }),
    refetchInterval: 3000,
    placeholderData: keepPreviousData,
  });
  // Not the address, which also holds the sending plan's state.
  const scroller = useKeptScroll<HTMLDivElement>(query, String(page));
  return (
    <>
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-4 phone:px-2">
        {query.error ? (
          <Notice title="任务列表未能加载" failure={failureOf(query.error)} />
        ) : !query.data ? (
          <Loading />
        ) : query.data.total === 0 ? (
          <Notice
            icon={ListChecks}
            title="尚未创建任务"
            detail="在导师列表勾选导师，按“写信”或“追问”创建任务"
            actions={
              <Link to="/mentors" className={buttonVariants()}>
                去导师列表
              </Link>
            }
          />
        ) : (
          query.data.tasks.map((t) => (
            <Link
              key={t.id}
              to="/tasks/$id"
              params={{ id: t.id }}
              className="mb-[3px] grid animate-fade-in grid-cols-[minmax(140px,1fr)_minmax(160px,1.5fr)_70px] items-center gap-5 rounded-md px-4 py-4 hover:bg-muted phone:grid-cols-[minmax(0,1fr)_64px] phone:gap-2"
            >
              <div className="min-w-0">
                <h2 className="truncate font-medium">{t.name}</h2>
                <p className="mt-1 text-xs text-muted-foreground">
                  {day(t.createdAt)} · {letterCount(t.progress)} 位导师
                  {t.progress.review > 0 && t.state !== "stopped" && (
                    <span className="text-foreground"> · {t.progress.review} 封待审核</span>
                  )}
                </p>
              </div>
              {/* docs/ui.md#风格: the numbers of each kind show under the pointer, and in full inside. */}
              <div className="phone:col-span-2 phone:row-start-2">
                <ProgressBar progress={t.progress} />
              </div>
              <TaskStatus state={t.state} />
            </Link>
          ))
        )}
      </div>
      <footer className="flex justify-end px-7 py-3 empty:hidden">
        <Pager
          page={page}
          total={query.data?.total ?? 0}
          pageSize={20}
          onPage={(p) => navigate({ search: (s) => ({ ...s, page: p > 1 ? p : undefined }), replace: true })}
        />
      </footer>
    </>
  );
}
const FILTERS: [DraftFilter, string][] = [
  ["all", "全部"],
  ["review", "待审核"],
  ["problems", "有问题"],
  ["generation_failed", "生成失败"],
  ["approved", "已批准"],
];
const DRAFT_STATE: Record<DraftState, [string, Tone]> = {
  generating: ["生成中", "info"],
  generation_failed: ["生成失败", "destructive"],
  review: ["待审核", "warning"],
  approved: ["待发送", "info"],
  cloud: ["云端待发", "info"],
  sending: ["发送中", "info"],
  maybe_sent: ["可能已发出", "warning"],
  sent: ["已发出", "success"],
  bounced: ["退信", "warning"],
  failed: ["发送失败", "destructive"],
  canceled: ["已取消", "faint"],
};

const awaitingReview = (d: DraftSummary) => d.state === "review";

function DraftStatus({ state, className }: { state: DraftState; className?: string }) {
  const [label, tone] = DRAFT_STATE[state];
  return <StatusLabel tone={tone} label={label} className={cn("text-xs text-muted-foreground", className)} />;
}
export function TaskReviewPage() {
  const { id } = useParams({ from: "/tasks/$id" });
  const search = useSearch({ from: "/tasks/$id" });
  const navigate = useNavigate({ from: "/tasks/$id" });
  const router = useRouter();
  const client = useQueryClient();
  const composer = useRef<ComposerHandle>(null);
  const [error, setError] = useState<Failure | null>(null);
  const [bulk, setBulk] = useState(false);
  const [changingSchedule, setChangingSchedule] = useState(false);
  const [handingOff, setHandingOff] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [restarting, setRestarting] = useState<NewTask | null>(null);
  const restart = useQuery({
    queryKey: ["restartTask", id],
    queryFn: () => call("restartTask", { id }),
    enabled: moreOpen,
  });
  const prepareRestart = useMutation({
    mutationFn: async () => {
      await flush();
      return call("restartTask", { id });
    },
    onSuccess: (form) => {
      setMoreOpen(false);
      setRestarting(form);
    },
  });
  const filter = search.filter ?? "all";
  const page = search.page ?? 1;
  const task = useQuery({ queryKey: ["getTask", id], queryFn: () => call("getTask", { id }), refetchInterval: 3000 });
  const list = useQuery({
    queryKey: ["listTaskDrafts", id, filter, page],
    queryFn: () => call("listTaskDrafts", { taskId: id, filter, page }),
    refetchInterval: 3000,
    placeholderData: keepPreviousData,
  });
  // The letters of the filter or page before stay on show until these arrive; they are not opened or
  // moved through meanwhile.
  const waiting = list.isPlaceholderData;
  const scroller = useKeptScroll<HTMLDivElement>(list, `${filter} ${page}`);
  // Every router navigation, including the sidebar and browser back, waits for the current letter's operations.
  useBeforeLeave(
    async () => {
      try {
        await flush();
        return false;
      } catch (e) {
        setError(failureOf(e));
        return true;
      }
    },
    () =>
      client.isMutating({ mutationKey: ["saveTaskDraft"] }) > 0 ||
      client.isMutating({ mutationKey: ["taskDraftAction", id] }) > 0,
  );
  const current = search.email ?? (waiting ? undefined : list.data?.drafts[0]?.id);
  useEffect(() => {
    const compact = matchMedia(COMPACT);
    function openFirst() {
      if (!search.email && current !== undefined && !compact.matches)
        void navigate({ search: (s) => ({ ...s, email: current }), replace: true });
    }
    openFirst();
    compact.addEventListener("change", openFirst);
    return () => compact.removeEventListener("change", openFirst);
  }, [current, search.email, navigate]);
  async function flush() {
    await composer.current?.flush();
    // Only an action still running when the user moves on can hold them here; an earlier failure was already shown.
    if (client.isMutating({ mutationKey: ["taskDraftAction", id] }) > 0)
      await waitForSaves(client, ["taskDraftAction", id]);
    setError(null);
  }
  /**
   * docs/ui.md#交互: a letter opened over the list is a step that going back undoes; one opened
   * beside the list, or moved on to from the one before, is not.
   */
  function choose(email: number | undefined, step = matchMedia(COMPACT).matches) {
    void navigate({ search: (s) => ({ ...s, email }), replace: !step });
  }
  /**
   * Shows a page of the list as it is now, and on it the letter `pick` chooses, if any; unless the
   * user has moved on since `from`, the history entry then, to another letter, page or filter, which
   * stays. With `back`, a page emptied since, as by approving its last letter, gives way to the one
   * before; J and K stay where they are.
   */
  function turn(to: number, from: string | undefined, pick: (shown: DraftPage) => number | undefined, back = false) {
    void client
      .fetchQuery({
        queryKey: ["listTaskDrafts", id, filter, to],
        queryFn: () => call("listTaskDrafts", { taskId: id, filter, page: to }),
      })
      .then((shown) => {
        if (back && shown.drafts.length === 0 && to > 1) return turn(to - 1, from, pick, back);
        const email = pick(shown);
        if (email !== undefined && router.history.location.state.__TSR_key === from)
          void navigate({ search: (s) => ({ ...s, page: to > 1 ? to : undefined, email }), replace: true });
      })
      .catch((e: unknown) => setError(failureOf(e)));
  }
  /**
   * docs/ui.md#任务: notes where the letter stands as the user approves it, since the list may be
   * read again before the approval returns. Once approved, the next letter waiting for review from
   * that place on, else the first one on the page; with none left, this one stays.
   */
  function approving(email: number) {
    const index = Math.max(
      0,
      (list.data?.drafts ?? []).findIndex((d) => d.id === email),
    );
    const from = router.history.location.state.__TSR_key;
    return () => {
      refreshTasks(client);
      turn(
        page,
        from,
        (shown) => (shown.drafts.slice(index).find(awaitingReview) ?? shown.drafts.find(awaitingReview))?.id ?? email,
        true,
      );
    };
  }
  function move(delta: 1 | -1) {
    if (waiting) return;
    const drafts = list.data?.drafts ?? [];
    // In a narrow window with only the list on show, J opens the first letter.
    if (search.email === undefined) {
      if (delta > 0 && drafts[0]) choose(drafts[0].id);
      return;
    }
    const next = drafts[drafts.findIndex((d) => d.id === current) + delta];
    const from = router.history.location.state.__TSR_key;
    if (next) choose(next.id, false);
    else if (delta > 0 && page * 50 < (list.data?.total ?? 0)) turn(page + 1, from, (shown) => shown.drafts[0]?.id);
    else if (delta < 0 && page > 1) turn(page - 1, from, (shown) => shown.drafts.at(-1)?.id);
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      const pressed = pageKey(e);
      if (pressed === "j") {
        e.preventDefault();
        move(1);
      }
      if (pressed === "k") {
        e.preventDefault();
        move(-1);
      }
      // Not the letter behind the list in a narrow window, which the user has not opened.
      if (pressed === "a" && search.email !== undefined) {
        e.preventDefault();
        composer.current?.approve();
      }
    }
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  });
  const action = useMutation({
    mutationFn: async (op: "pauseTask" | "resumeTask" | "stopTask" | "deleteTask" | "retryTaskGeneration") => {
      await flush();
      if (op === "retryTaskGeneration") await call(op, { taskId: id, id: null });
      else await call(op, { id });
      if (op === "deleteTask") await openSection(router, "/tasks");
    },
    onSuccess: () => refreshTasks(client),
  });
  const withdrawCloud = useMutation({
    mutationFn: () => call("withdrawFromCloud", { task: id }),
    onSettled: () => refreshTasks(client),
  });
  if (task.error) return <Notice title="任务未能加载" failure={failureOf(task.error)} />;
  const t = task.data;
  if (!t) return <Loading />;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {restarting && (
        <CreateTaskDialog
          ids={restarting.ids}
          kind={restarting.kind}
          initial={restarting}
          onClose={() => setRestarting(null)}
        />
      )}
      <header className="space-y-3 border-b border-border px-5 py-4 phone:px-3">
        <div className="flex items-center gap-2">
          {/* A letter open over the list has an arrow of its own. */}
          <BackButton
            up={() => void navigate({ to: "/tasks", replace: true })}
            className={search.email === undefined ? undefined : "compact:hidden"}
          />
          <h1 className="min-w-0 grow truncate text-lg font-semibold">{t.name}</h1>
          <TaskStatus state={t.state} className="phone:hidden" />
          {(t.state === "active" || t.state === "paused") &&
            // Going on writes the letters still to write; with none left, it calls no model.
            (t.state === "paused" && t.writer === "ai" && t.progress.generating > 0 ? (
              <ModelAction
                feature="writing"
                variant="quiet"
                modelIds={[t.modelConfigId]}
                checked
                disabled={action.isPending}
                onWrite={() => action.mutate("resumeTask")}
              >
                继续
              </ModelAction>
            ) : t.state === "active" && t.progress.cloud > 0 ? (
              <PauseWithCloud
                count={t.progress.cloud}
                disabled={action.isPending}
                onPause={(withdraw) =>
                  action.mutate("pauseTask", { onSuccess: () => withdraw && withdrawCloud.mutate() })
                }
              />
            ) : (
              <Button
                variant="quiet"
                disabled={action.isPending}
                onClick={() => action.mutate(t.state === "paused" ? "resumeTask" : "pauseTask")}
              >
                {t.state === "paused" ? "继续" : "暂停"}
              </Button>
            ))}
          <Popover open={moreOpen} onOpenChange={setMoreOpen}>
            <PopoverTrigger render={<Button variant="ghost" size="icon" aria-label="更多" />}>
              <MoreHorizontal />
            </PopoverTrigger>
            <PopoverContent align="end">
              <button
                className={MENU_ITEM}
                disabled={!restart.data?.ids.length || prepareRestart.isPending}
                onClick={() => prepareRestart.mutate()}
              >
                重新发起未成功的
              </button>
              {/* Notes wrap within the menu's width rather than widen it. */}
              {restart.data?.ids.length === 0 && (
                <p className="w-0 min-w-full px-3 pb-2 text-xs text-muted-foreground">
                  无已取消、发送失败、生成失败或退信的导师
                </p>
              )}
              {(restart.error ?? prepareRestart.error) && (
                <FailureNote
                  className="w-0 min-w-full px-3 pb-2 text-sm text-destructive"
                  failure={failureOf(restart.error ?? prepareRestart.error)}
                />
              )}
              {t.state !== "stopped" && (
                <button
                  className={MENU_ITEM}
                  onClick={() => {
                    setMoreOpen(false);
                    setChangingSchedule(true);
                  }}
                >
                  修改发送时间
                </button>
              )}
              {t.state !== "stopped" && t.kind === "first" && t.schedule.kind === "window" && (
                <button
                  className={MENU_ITEM}
                  onClick={() => {
                    setMoreOpen(false);
                    setHandingOff(true);
                  }}
                >
                  交给云端发送
                </button>
              )}
              {t.state !== "stopped" && (
                <Confirm
                  trigger={<button className={MENU_ITEM}>停止任务</button>}
                  message={`停止后，未发出的邮件全部取消，任务无法继续。正在发送的邮件会完成发送。${
                    t.progress.cloud > 0
                      ? `已交给云端的 ${t.progress.cloud} 封会去云端撤回；无法连接服务器时，到点仍可能发出。`
                      : ""
                  }`}
                  action="停止任务"
                  onConfirm={() => action.mutate("stopTask")}
                />
              )}
              <Confirm
                trigger={<button className={`${MENU_ITEM} hover:text-destructive`}>删除任务</button>}
                message={
                  t.progress.cloud > 0
                    ? `有 ${t.progress.cloud} 封邮件已交给云端，请先把它们撤回到本地再删除任务`
                    : "删除任务和未发出的邮件？发出过的邮件保留在导师往来中。有正在发送的邮件时无法删除。"
                }
                action="删除任务"
                onConfirm={() => action.mutate("deleteTask")}
              />
            </PopoverContent>
          </Popover>
        </div>
        {scheduleText(t.schedule, true) === scheduleText(t.schedule) ? (
          <p className="text-sm text-muted-foreground">{scheduleText(t.schedule)}</p>
        ) : (
          <Tooltip content={scheduleText(t.schedule)}>
            <p className="w-fit text-sm text-muted-foreground">{scheduleText(t.schedule, true)}</p>
          </Tooltip>
        )}
        <ProgressBar progress={t.progress} labels />
        {t.state === "paused" &&
          (t.pauseReason ? (
            <FailureNote failure={t.pauseReason} className="text-sm text-warning" />
          ) : (
            <p className="text-sm text-warning">你已暂停任务。可以继续审核和批准，继续任务后才会发出。</p>
          ))}
        {(error || action.error || withdrawCloud.error) && (
          <FailureNote
            role="alert"
            className="text-sm text-destructive"
            failure={error ?? failureOf(action.error ?? withdrawCloud.error)}
          />
        )}
        {withdrawCloud.data && withdrawCloud.data.sending > 0 && (
          <p className="text-sm text-muted-foreground">
            {withdrawCloud.data.sending} 封正在发送，无法撤回，稍后同步结果
          </p>
        )}
      </header>
      <div className="grid min-h-0 flex-1 grid-cols-[250px_minmax(0,1fr)_280px] narrow:grid-cols-[230px_minmax(0,1fr)] compact:grid-cols-1">
        <section
          className={`flex min-h-0 flex-col border-r border-border compact:border-0 ${search.email ? "compact:hidden" : ""}`}
        >
          <div className="space-y-2 p-3">
            <Select
              aria-label="筛选草稿"
              value={filter}
              options={FILTERS}
              onChange={(next) =>
                void navigate({ search: { filter: next === "all" ? undefined : next, page: undefined }, replace: true })
              }
            />
            {t.progress.review > 0 && t.state !== "stopped" && (
              <Button
                variant="quiet"
                className="w-full"
                onClick={() => {
                  void flush()
                    .then(() => {
                      client.removeQueries({ queryKey: ["prepareTaskApproval", id] });
                      setBulk(true);
                    })
                    .catch((e: unknown) => setError(failureOf(e)));
                }}
              >
                批准全部待审核
              </Button>
            )}
            {t.progress.generationFailed > 0 && t.state !== "stopped" && (
              // Retrying writes with the task's model, which may wait for consent like going on does.
              <ModelAction
                feature="writing"
                modelIds={[t.modelConfigId]}
                checked
                disabled={action.isPending}
                onWrite={() => action.mutate("retryTaskGeneration")}
                renderTrigger={(props) => (
                  <Button variant="ghost" className="w-full" {...props}>
                    重试全部生成失败的
                  </Button>
                )}
              />
            )}
          </div>
          <div ref={scroller} className="min-h-0 flex-1 space-y-[3px] overflow-y-auto px-2">
            {list.error ? (
              <Notice title="草稿列表未能加载" failure={failureOf(list.error)} />
            ) : !list.data ? (
              <Loading />
            ) : list.data.total === 0 ? (
              <Notice icon={SearchX} title="无符合条件的邮件" detail="可更换筛选条件查看" />
            ) : (
              list.data.drafts.map((d) => (
                <button
                  key={d.id}
                  onClick={() => choose(d.id)}
                  aria-current={current === d.id}
                  className={`flex w-full items-center gap-3 rounded-md px-3 py-3 text-left ${current === d.id ? "bg-selected" : "hover:bg-muted"}`}
                >
                  <Avatar id={d.mentorId} name={d.name} />
                  <span className="min-w-0 grow">
                    <span className="block truncate font-medium">{d.name}</span>
                    <span className="mt-1 flex items-center gap-2 text-xs">
                      <DraftStatus state={d.state} />
                      {d.problems > 0 && <span className="truncate text-warning">{d.problems} 个问题</span>}
                    </span>
                  </span>
                </button>
              ))
            )}
          </div>
          <footer className="flex justify-end p-3 empty:hidden">
            <Pager
              page={page}
              total={list.data?.total ?? 0}
              onPage={(n) => navigate({ search: (s) => ({ ...s, page: n, email: undefined }), replace: true })}
            />
          </footer>
        </section>
        {current ? (
          <DraftDetail
            key={current}
            id={current}
            task={t}
            composer={composer}
            chosen={search.email !== undefined}
            onBack={() => choose(undefined, false)}
            onApprove={() => approving(current)}
          />
        ) : (
          <section className="compact:hidden">
            <Notice icon={Mail} title="选择一封草稿开始审核" detail="草稿会陆续出现在左边" />
          </section>
        )}
      </div>
      {changingSchedule && <ChangeSchedule task={t} onClose={() => setChangingSchedule(false)} />}
      {handingOff && <CloudSendDialog task={id} onClose={() => setHandingOff(false)} />}
      {bulk && <BulkApproval task={t} onClose={() => setBulk(false)} />}
    </div>
  );
}
function DraftDetail({
  id,
  task,
  composer,
  chosen,
  onBack,
  onApprove,
}: {
  id: number;
  task: TaskSummary;
  composer: RefObject<ComposerHandle | null>;
  /** Whether the user chose this letter, which a narrow window then shows in place of the list. */
  chosen: boolean;
  onBack: () => void;
  onApprove: () => () => void;
}) {
  const client = useQueryClient();
  const key = { taskId: task.id, id };
  const draft = useQuery({
    queryKey: ["getTaskDraft", id],
    queryFn: () => call("getTaskDraft", key),
    refetchInterval: 3000,
  });
  const m = useQuery({
    queryKey: ["getMentor", draft.data?.mentorId],
    queryFn: () => call("getMentor", { id: draft.data?.mentorId ?? 0 }),
    enabled: draft.data !== undefined,
  });
  const materials = useQuery({ queryKey: ["listMaterials"], queryFn: () => call("listMaterials", {}) });
  const placeholders = usePlaceholders();
  const action = useMutation({
    mutationKey: ["taskDraftAction", task.id],
    mutationFn: async (
      op: "removeTaskEmail" | "regenerateTaskEmail" | "reapplyTaskTemplate" | "withdrawEmail" | "retryTaskGeneration",
    ) => {
      await composer.current?.flush();
      if (op === "withdrawEmail") await call(op, { id });
      else if (op === "retryTaskGeneration") await call(op, key);
      else await call(op, key);
      if (op === "regenerateTaskEmail") dropFactChecks(client, ["getTaskDraft", id]);
      if (op === "reapplyTaskTemplate") {
        const stored = await call("getTaskDraft", key);
        await client.cancelQueries({ queryKey: ["getTaskDraft", id] });
        // The composer shows it in place of the letter, all of whose saves are done.
        client.setQueryData(["getTaskDraft", id], stored);
      }
    },
    onSuccess: () => refreshTasks(client),
  });
  const error = draft.error ?? m.error ?? materials.error ?? placeholders.error;
  const d = draft.data;
  const mentor = m.data;
  const pane = `min-h-0 min-w-0 overflow-y-auto ${chosen ? "" : "compact:hidden"}`;
  const back = <BackButton up={onBack} className="hidden compact:inline-flex" />;
  if (error || !d || !mentor || !materials.data || !placeholders.data)
    return (
      <section className={`grid grid-rows-[auto_minmax(0,1fr)] ${pane}`}>
        <div className="px-5 pt-4 phone:px-3">{back}</div>
        {error ? <Notice title="邮件未能加载" failure={failureOf(error)} /> : <Loading />}
      </section>
    );
  const editable = d.state === "review" && task.state !== "stopped";
  return (
    <>
      <section className={pane}>
        <div className="flex items-center gap-2 px-5 pt-4 phone:px-3">
          {back}
          <div className="min-w-0 grow">
            <p className="font-medium">{mentor.name}</p>
            <p className="truncate text-sm text-muted-foreground">{mentor.emails[0] ?? "未填写邮箱"}</p>
          </div>
          <DraftStatus state={d.state} />
          {["generating", "generation_failed", "review", "approved", "failed"].includes(d.state) &&
            task.state !== "stopped" && (
              <Confirm
                trigger={
                  <Button variant="ghost" size="sm" disabled={action.isPending}>
                    移出任务
                  </Button>
                }
                message="移出这位导师？这封邮件将取消，导师资料保留。"
                action="移出任务"
                onConfirm={() => action.mutate("removeTaskEmail")}
              />
            )}
        </div>
        {d.state === "generating" ? (
          <Notice
            title="AI 正在写"
            detail={task.state === "paused" ? "任务已暂停，继续后生成排队中的草稿" : "可先审核其他草稿"}
          />
        ) : d.state === "generation_failed" ? (
          <div className="space-y-3 p-5">
            {d.error && <FailureNote failure={d.error} lead="生成失败：" className="text-warning" />}
            <ModelAction
              feature="writing"
              modelIds={[task.modelConfigId]}
              checked
              disabled={action.isPending || task.state === "stopped"}
              onWrite={() => action.mutate("retryTaskGeneration")}
              renderTrigger={(props) => <Button {...props}>重试</Button>}
            />
          </div>
        ) : (
          <TaskLetter
            key={`${id}-${d.state}`}
            ref={composer}
            mentor={mentor}
            draft={d}
            placeholders={placeholders.data}
            materials={materials.data}
            task={task}
            onApprove={onApprove}
            replacing={action.isPending}
            actions={
              editable && (
                <Confirm
                  trigger={
                    <Button variant="ghost" disabled={action.isPending}>
                      {task.writer === "ai" ? "重新生成" : "重新套用模板"}
                    </Button>
                  }
                  message={
                    task.kind === "follow_up"
                      ? "替换当前这封的正文？修改过的内容将被替换，仍需重新审核。"
                      : "替换当前这封的主题和正文？修改过的内容将被替换，仍需重新审核。"
                  }
                  action="替换"
                  onConfirm={() => action.mutate(task.writer === "ai" ? "regenerateTaskEmail" : "reapplyTaskTemplate")}
                />
              )
            }
          />
        )}
        <div className="flex flex-wrap gap-2 px-5 pb-5 empty:hidden phone:px-3">
          {d.state === "approved" && (
            <>
              <p className="w-full text-sm text-muted-foreground">
                {d.plannedAt === null
                  ? "无法排期，已列入待处理"
                  : d.latestAt === null
                    ? "等待发送"
                    : `计划 ${scheduledAt(d.plannedAt)} 发送`}
              </p>
              <ScheduleActions id={d.id} initial={d.plannedAt ?? undefined} />
            </>
          )}
          {(d.state === "approved" || d.state === "failed") && task.state !== "stopped" && (
            <Button variant="ghost" size="sm" onClick={() => action.mutate("withdrawEmail")}>
              改回草稿
            </Button>
          )}
          {d.cancelReason && (
            <p className="w-full text-sm text-warning">
              已取消：{d.cancelReason}
              {d.state !== "canceled" && "，等待发送结果"}
              {task.kind === "follow_up" && ["导师已回信", "上一封被退回"].includes(d.cancelReason) && (
                <Link to="/mentors/$mentorId" params={{ mentorId: mentor.id }} className="ml-3 text-brand-text">
                  去回复
                </Link>
              )}
            </p>
          )}
          {d.error && d.state !== "generation_failed" && (
            <FailureNote failure={d.error} className="w-full text-sm text-warning" />
          )}
          {action.error && (
            <FailureNote className="w-full text-sm text-destructive" failure={failureOf(action.error)} />
          )}
        </div>
      </section>
      <aside className="min-h-0 overflow-y-auto border-l border-border p-5 text-sm narrow:hidden">
        <h2 className="mb-4 text-base font-semibold">匹配结果</h2>
        {mentor.analysis.result ? (
          <div className="space-y-4">
            <p className="text-2xl font-semibold">
              {mentor.analysis.result.score}
              <span className="ml-1 text-xs font-normal text-muted-foreground">分</span>
            </p>
            <p>{mentor.analysis.result.reason}</p>
            {(
              [
                ["契合方向", mentor.analysis.result.directions],
                ["建议强调", mentor.analysis.result.highlights],
                ["风险", mentor.analysis.result.risks],
              ] satisfies [string, string[]][]
            ).map(
              ([label, items]) =>
                items.length > 0 && (
                  <div key={label}>
                    <h3 className="mb-2 text-muted-foreground">{label}</h3>
                    <ul className="space-y-2">
                      {items.map((s) => (
                        <li key={s}>{s}</li>
                      ))}
                    </ul>
                  </div>
                ),
            )}
          </div>
        ) : (
          <p className="text-muted-foreground">尚未分析匹配度</p>
        )}
        <Link to="/mentors/$mentorId" params={{ mentorId: mentor.id }} className="mt-5 inline-block text-brand-text">
          查看导师资料
        </Link>
      </aside>
    </>
  );
}
function BulkApproval({ task, onClose }: { task: TaskSummary; onClose: () => void }) {
  const client = useQueryClient();
  const [skip, setSkip] = useState(true);
  const drafts = useQuery({
    queryKey: ["prepareTaskApproval", task.id],
    queryFn: () => call("prepareTaskApproval", { id: task.id }),
    staleTime: Infinity,
    gcTime: 0,
    meta: { kept: true },
  });
  const style = useQuery({ queryKey: ["getLetterStyle"], queryFn: () => call("getLetterStyle", {}) });
  const chosen = drafts.data?.filter((d) => !skip || d.problems === 0) ?? [];
  const timing = useQuery({
    queryKey: ["previewTaskSchedule", task.id, chosen.map((d) => d.id)],
    queryFn: () => call("previewTaskSchedule", { taskId: task.id, ids: chosen.map((d) => d.id) }),
    enabled: task.schedule.kind === "window" && drafts.isSuccess,
  });
  const problematic = drafts.data?.filter((d) => d.problems > 0).length ?? 0;
  const approve = useMutation({
    mutationFn: async () => {
      if (!style.data) return;
      await call("approveTaskEmails", {
        taskId: task.id,
        emails: chosen.map((d) => ({
          id: d.id,
          attachments: d.attachments,
          subject: d.subject,
          bodyMd: d.bodyMd,
          html: letterHtml(d.bodyMd, style.data),
          text: letterText(d.bodyMd),
        })),
      });
    },
    onSuccess: () => {
      refreshTasks(client);
      onClose();
    },
  });
  return (
    <Dialog open onOpenChange={(open) => !open && !approve.isPending && onClose()}>
      <DialogContent className="w-[480px]">
        <DialogHeader>批准全部待审核</DialogHeader>
        <DialogBody className="space-y-3 py-4">
          <p>
            当前有 {drafts.data?.length ?? 0} 封待审核，其中 {problematic} 封有问题
          </p>
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={skip} onCheckedChange={setSkip} />
            跳过有问题的邮件
          </label>
          {task.schedule.kind === "window" && (
            <p className="text-sm">
              {timing.data
                ? `预计排期：${timing.data.dates.map((d) => day(new Date(`${d}T12:00`).getTime())).join("、") || "无可用窗口"}。${timing.data.unplaced > 0 ? `${timing.data.unplaced} 封无法排期，将列入待处理。` : ""}`
                : "正在核对剩余窗口…"}
            </p>
          )}
          <p className="text-sm text-muted-foreground">
            将批准 {chosen.length} 封。
            {task.state === "paused"
              ? "任务已暂停，继续任务后才会发出。"
              : task.schedule.kind === "window"
                ? "批准后按所选窗口排期。"
                : "批准后按邮箱余量依次发出。"}
            之后生成的草稿不包括在内。
          </p>
          <p className="text-sm text-muted-foreground">附件按各封草稿当前的清单发送，请在批准前核对。</p>
          {(drafts.error ?? style.error ?? approve.error ?? timing.error) && (
            <FailureNote
              className="text-sm text-destructive"
              failure={failureOf(drafts.error ?? style.error ?? approve.error ?? timing.error)}
            />
          )}
        </DialogBody>
        <DialogFooter className="justify-end">
          <Button variant="ghost" onClick={onClose} disabled={approve.isPending}>
            取消
          </Button>
          <Button
            disabled={
              !drafts.data ||
              !style.data ||
              chosen.length === 0 ||
              approve.isPending ||
              (task.schedule.kind === "window" && !timing.data)
            }
            onClick={() => approve.mutate()}
          >
            批准 {chosen.length} 封
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Pausing a task some of whose emails the official server is to send: they still go, unless taken back too. */
function PauseWithCloud({
  count,
  disabled,
  onPause,
}: {
  count: number;
  disabled: boolean;
  onPause: (withdraw: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [withdraw, setWithdraw] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={<Button variant="quiet" disabled={disabled} />}>暂停</PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-3">
        <p>其中 {count} 封已交给云端，会照常发出</p>
        <label className="mt-2 flex items-center gap-2">
          <Checkbox checked={withdraw} onCheckedChange={setWithdraw} />
          <span>一起撤回到本地</span>
        </label>
        <div className="mt-3 flex justify-end gap-2">
          <Button variant="quiet" onClick={() => setOpen(false)}>
            取消
          </Button>
          <Button
            onClick={() => {
              setOpen(false);
              onPause(withdraw);
            }}
          >
            暂停
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
