import { keepPreviousData, skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Loading } from "@/components/loading";
import { ErrorAlert, FailureDetails, FailureNote } from "@/components/failure";
import { type ReactNode, useState } from "react";
import { exportCrawlLog } from "@/api/app";
import { call, failureOf, UiError } from "@/api/call";
import type { CrawlOption, CrawlPage, CrawlRun, CrawlStage, CrawlSummary, PageKind, TokenTotals } from "@/api/types";
import { ModelAction, AiIcon } from "@/components/ai-writing";
import { featureModel } from "@/components/model-dialog";
import { Confirm } from "@/components/batch-bar";
import { Field, formClose } from "@/components/form";
import { Pager, useLastPage } from "@/components/mentor-table";
import { Button } from "@/components/ui/button";
import { Help } from "@/components/ui/help";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { StatusLabel, type Tone } from "@/components/ui/status-dot";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { costEstimate, day, money, time } from "@/format";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { desktop } from "@/host";
import { useKeptScroll } from "@/kept-scroll";
import { useNow } from "@/now";

const STAGES: Record<CrawlStage, [string, Tone]> = {
  lists: ["正在找名单", "info"],
  profiles: ["正在读个人页", "info"],
  enrich: ["正在补全信息", "info"],
  paused: ["已暂停", "warning"],
  done: ["已完成", "success"],
  failed: ["未能完成", "destructive"],
  canceled: ["已取消", "faint"],
};

/** What reading a page for a mentor takes, as measured on 13 school sites in November 2026. */
export const PAGE = { input: 2800, output: 200 };

export const PAGE_TOKENS = PAGE.input + PAGE.output;

/**
 * docs/ui.md#找导师: a crawl by the school and college it found, else by where it started; an Agent's
 * submission by its school. Short enough for a menu or a line.
 */
export function crawlName(c: Pick<CrawlOption, "kind" | "url" | "university" | "school">): string {
  if (c.kind === "mentors") return "补全已有导师";
  const unit = [c.university, c.school].filter(Boolean).join(" ");
  if (c.kind === "agent") return unit ? `Agent 提交：${unit}` : "Agent 提交";
  return (
    unit ||
    (c.url ?? "")
      .replace(/^https?:\/\//, "")
      .replace(/\/$/, "")
      .slice(0, 48)
  );
}

export function refreshCrawls(client: ReturnType<typeof useQueryClient>) {
  for (const key of [
    "listCrawls",
    "crawlOptions",
    "crawlWork",
    "getCrawl",
    "crawlUsage",
    "listCandidates",
    "getCandidate",
    "previewCandidates",
    "previewEnrich",
    "previewEnrichMentors",
    "stats",
  ])
    void client.invalidateQueries({ queryKey: [key] });
}

export function Crawls() {
  const s = useSearch({ from: "/find" });
  const navigate = useNavigate({ from: "/find" });
  const client = useQueryClient();
  const { data: urls = "" } = useQuery({
    queryKey: ["crawlUrls"],
    queryFn: skipToken,
    initialData: "",
    gcTime: Infinity,
  });
  const setUrls = (value: string) => client.setQueryData(["crawlUrls"], value);
  const validation = useQuery({
    queryKey: ["checkCrawlUrls", urls],
    queryFn: () => call("checkCrawlUrls", { urls }),
    retry: false,
  });
  const models = useQuery({ queryKey: ["listModelConfigs"], queryFn: () => call("listModelConfigs", {}) });
  const chosen = models.data && featureModel(models.data, "crawl");
  const records = useQuery({
    queryKey: ["listCrawls", s.recordPage],
    queryFn: () => call("listCrawls", { page: s.recordPage }),
    refetchInterval: 2000,
    placeholderData: keepPreviousData,
  });
  // The address also holds the other tabs' state.
  const scroller = useKeptScroll<HTMLDivElement>(records, String(s.recordPage));
  useLastPage(records.isSuccess && !records.isFetching ? records.data.total : undefined, s.recordPage, (recordPage) =>
    navigate({ search: (old) => ({ ...old, recordPage }), replace: true }),
  );
  const start = useMutation({
    mutationFn: () => {
      if (!chosen) throw new UiError("请在设置中添加模型");
      return call("startCrawl", { urls, modelId: chosen.id });
    },
    onError: () => client.invalidateQueries({ queryKey: ["listModelConfigs"] }),
    onSuccess: (r) => {
      setUrls("");
      refreshCrawls(client);
      void navigate({ search: (old) => ({ ...old, recordPage: 1, detail: r.id }), replace: true });
    },
  });
  return (
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-6 pb-8 phone:px-4">
      <section className="mb-6 space-y-3 rounded-lg bg-muted p-4">
        <div className="flex items-center gap-1">
          <label className="font-medium" htmlFor="crawl-urls">
            学院官网或教师名单网址
          </label>
          <Help name="crawl" label="智能整理">
            <p>自动寻找名单和分类，读取个人页后进入候选审核。</p>
            <p>一位导师约 {PAGE_TOKENS} Token，实际用量随人数和网页长度变化，另计寻找名单的用量。</p>
            <p>网页标题、文字、链接文字和公开的导师资料会发给模型服务商。</p>
          </Help>
        </div>
        <Textarea
          id="crawl-urls"
          // docs/ui.md#控件: on the panel's --muted, the field is white.
          className="bg-background"
          rows={3}
          value={urls}
          placeholder="每行一个网址，也可以填写一位导师的个人页"
          onChange={(e) => setUrls(e.target.value)}
          aria-describedby="crawl-usage crawl-url-error"
          aria-invalid={!!urls.trim() && validation.isError}
        />
        <p id="crawl-usage" className="text-sm text-muted-foreground">
          由 AI 读网页整理，找到的导师进入候选审核，一位导师
          {chosen?.rate ? costEstimate(chosen.rate, PAGE.input, PAGE.output, 3) : `约 ${PAGE_TOKENS} Token`}
        </p>
        <ModelAction feature="crawl" disabled={start.isPending || !validation.data} onWrite={() => start.mutate()}>
          <AiIcon />
          {start.isPending ? "正在开始…" : "开始整理"}
        </ModelAction>
        <div id="crawl-url-error" className="text-sm text-muted-foreground">
          {urls.trim() &&
            (validation.error ? (
              <FailureNote failure={failureOf(validation.error)} />
            ) : validation.isLoading ? (
              "正在检查网址…"
            ) : null)}
        </div>
        <ErrorAlert error={models.error ?? start.error} />
      </section>
      <h2 className="mb-2 text-lg font-medium">整理记录</h2>
      <ErrorAlert error={records.error} />
      {records.isPending && <Loading />}
      {records.data?.total === 0 && <p className="text-muted-foreground">尚无整理记录，从上方填写网址开始</p>}
      <div className="flex flex-col gap-[3px]">
        {records.data?.crawls.map((c) => (
          <CrawlRow key={c.id} crawl={c} />
        ))}
      </div>
      <Pages
        page={s.recordPage}
        total={records.data?.total ?? 0}
        onPage={(recordPage) => void navigate({ search: (old) => ({ ...old, recordPage }), replace: true })}
      />
      {s.detail && <CrawlDialog key={s.detail} id={s.detail} />}
    </div>
  );
}

/** docs/ui.md#找导师: a crawl's state, and while it reads profiles or fills candidates in, how far it has got. */
function CrawlStatus({ crawl: c, className }: { crawl: CrawlSummary; className?: string }) {
  const [name, tone] = STAGES[c.stage];
  const label =
    c.stage === "profiles"
      ? `读个人页 ${c.profilesDone}/${c.profiles}`
      : c.stage === "enrich"
        ? `补全还剩 ${c.enrichRemaining} 位`
        : name;
  return <StatusLabel tone={tone} label={label} className={className} />;
}

/** What a crawl has found: once it stops reading for one of a website, as all along for the others. */
function found(c: CrawlSummary): string | false {
  if (c.kind === "agent") return `收到 ${c.candidates} 位导师`;
  if (c.kind === "mentors") return `补全 ${c.candidates} 位`;
  // With none found, the line of its reason says what there is to say.
  return c.state !== "running" && c.candidates > 0 && `找到 ${c.candidates} 位导师，${c.withEmail} 位有邮箱`;
}

function CrawlRow({ crawl: c }: { crawl: CrawlSummary }) {
  const navigate = useNavigate({ from: "/find" });
  const summary = found(c);
  return (
    <div className="flex animate-fade-in items-center gap-2 rounded-md hover:bg-muted phone:flex-wrap">
      <button
        className="min-w-0 grow px-4 py-3 text-left"
        // The address says whose details are open; as any dialog, they are a step of their own.
        onClick={() => void navigate({ search: (s) => ({ ...s, detail: c.id }), replace: true })}
      >
        <span className="flex items-center gap-3">
          <span className="min-w-0 grow truncate font-medium">{crawlName(c)}</span>
          <CrawlStatus crawl={c} className="text-sm text-muted-foreground" />
        </span>
        <span className="mt-1 block truncate text-xs text-muted-foreground">
          {day(c.createdAt)} {time(c.createdAt)}
          {summary && ` · ${summary}`}
        </span>
        {c.error && <span className="mt-1 block truncate text-xs text-warning">{c.error.message}</span>}
      </button>
      {/* As wide on every row, so that their states line up. */}
      <div className="flex w-28 shrink-0 items-center justify-end gap-1 pr-3 phone:w-full phone:pb-2 phone:empty:hidden">
        <CrawlActions crawl={c} row />
      </div>
    </div>
  );
}

/** "继续" of a paused crawl, which reads only the pages still to read; with none left, it calls no model. */
export function ResumeCrawl({
  crawl: c,
  size,
  disabled,
  onResume,
}: {
  crawl: CrawlSummary;
  size?: "sm";
  disabled: boolean;
  onResume: () => void;
}) {
  return c.remaining > 0 ? (
    <ModelAction
      feature="crawl"
      variant="quiet"
      size={size}
      disabled={disabled}
      modelIds={c.modelIds}
      onWrite={onResume}
    >
      继续
    </ModelAction>
  ) : (
    <Button variant="quiet" size={size} disabled={disabled} onClick={onResume}>
      继续
    </Button>
  );
}

/** docs/ui.md#找导师: what can be done with a crawl now; its row offers only the next step, its details all. */
function CrawlActions({ crawl: c, row = false }: { crawl: CrawlSummary; row?: boolean }) {
  const client = useQueryClient();
  const navigate = useNavigate({ from: "/find" });
  const mutation = useMutation({
    mutationFn: (action: "pauseCrawl" | "resumeCrawl" | "cancelCrawl") => call(action, { id: c.id }),
    onSuccess: () => refreshCrawls(client),
    onError: () => client.invalidateQueries({ queryKey: ["listModelConfigs"] }),
  });
  const going = c.state === "running" || c.state === "paused";
  return (
    <>
      {c.state === "running" && (
        <Button variant="quiet" disabled={mutation.isPending} onClick={() => mutation.mutate("pauseCrawl")}>
          暂停
        </Button>
      )}
      {c.state === "paused" && (
        <ResumeCrawl crawl={c} disabled={mutation.isPending} onResume={() => mutation.mutate("resumeCrawl")} />
      )}
      {going && !row && (
        <Confirm
          trigger={
            <Button variant="ghost" disabled={mutation.isPending}>
              取消
            </Button>
          }
          message="取消这次整理？已找到的候选和补到的资料会保留，仍可审核。"
          action="取消整理"
          onConfirm={() => mutation.mutate("cancelCrawl")}
        />
      )}
      {c.pending > 0 && !(row && going) && (
        <Button
          variant="ghost"
          onClick={() =>
            void navigate({
              search: (s) => ({
                ...s,
                tab: "candidates",
                crawl: c.id,
                filter: "all",
                keyword: undefined,
                processed: false,
                page: 1,
                candidate: undefined,
                detail: undefined,
              }),
            })
          }
        >
          查看候选
        </Button>
      )}
      <ErrorAlert error={mutation.error} />
    </>
  );
}

/** docs/ui.md#找导师: all about one crawl, opened from its row as a step that going back closes. */
function CrawlDialog({ id }: { id: number }) {
  const client = useQueryClient();
  const navigate = useNavigate({ from: "/find" });
  const [editing, setEditing] = useState(false);
  const close = () => void navigate({ search: (s) => ({ ...s, detail: undefined }), replace: true });
  const [page, setPage] = useState(1);
  const detail = useQuery({
    queryKey: ["getCrawl", id, page, true],
    queryFn: () => call("getCrawl", { id, page, failed: true }),
    refetchInterval: 2000,
    placeholderData: keepPreviousData,
  });
  const c = detail.data?.summary;
  const usage = useQuery({
    queryKey: ["crawlUsage", id],
    queryFn: () => call("crawlUsage", { id }),
    enabled: c?.kind === "site",
    // Also once the crawl stops: the calls under way then are paid for as they answer.
    refetchInterval: 2000,
  });
  const now = useNow();
  const retry = useMutation({
    mutationFn: (target: number | null) => call("retryCrawl", { id, page: target }),
    onSuccess: () => refreshCrawls(client),
    onError: () => client.invalidateQueries({ queryKey: ["listModelConfigs"] }),
  });
  const exported = useMutation({ mutationFn: () => exportCrawlLog(id) });
  const remove = useMutation({
    mutationFn: () => call("deleteCrawl", { id }),
    onSuccess: () => {
      // The candidates may be filtered by this crawl, which is gone now.
      void navigate({
        search: (s) =>
          s.crawl === id ? { ...s, detail: undefined, crawl: undefined, page: 1 } : { ...s, detail: undefined },
        replace: true,
      });
      refreshCrawls(client);
    },
  });
  const d = detail.data;
  return (
    <Dialog open {...formClose(editing, false, close)}>
      <DialogContent className="w-[760px]">
        <DialogHeader>{c ? crawlName(c) : "整理详情"}</DialogHeader>
        <DialogBody className="space-y-5 pb-4 text-sm">
          <ErrorAlert error={detail.error ?? usage.error ?? retry.error} />
          {!d || !c ? (
            !detail.error && <Loading />
          ) : (
            <>
              {c.kind === "site" && (
                <div className="space-y-1">
                  {d.urls.map((url) => (
                    <p key={url} className="break-all text-muted-foreground select-text">
                      {url}
                    </p>
                  ))}
                  <CrawlUnit crawl={c} onEditing={setEditing} />
                </div>
              )}
              <dl className="grid grid-cols-3 gap-x-6 gap-y-4 rounded-lg bg-muted p-4 phone:grid-cols-2">
                <Figure label="状态">
                  <CrawlStatus crawl={c} />
                </Figure>
                <Figure label={c.kind === "agent" ? "收到导师" : c.kind === "mentors" ? "补全导师" : "找到导师"}>
                  {c.candidates} 位
                </Figure>
                <Figure label="有邮箱">{c.withEmail} 位</Figure>
                {c.kind === "site" && (
                  <>
                    <Figure label="个人页（已读/共）">
                      {c.profilesDone} / {c.profiles}
                    </Figure>
                    <Figure label="用量">{usage.data ? spent(usage.data) : "—"}</Figure>
                    <Figure label="用时">{elapsed(d.runs, now)}</Figure>
                  </>
                )}
              </dl>
              {c.error && <FailureNote failure={c.error} className="text-warning" />}
              <div className="flex flex-wrap items-center gap-2 empty:hidden">
                <CrawlActions crawl={c} />
              </div>
              {d.limits.length > 0 && (
                <p className="rounded-md bg-warning-soft p-3 text-warning">名单可能不完整：{d.limits.join("；")}</p>
              )}
              {d.pageTotal > 0 && (
                <section className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="mr-auto font-medium">未打开的页面 · {d.pageTotal} 页</h3>
                    {c.retryable > 1 && (
                      <ModelAction
                        feature="crawl"
                        modelIds={c.retryModelIds}
                        disabled={retry.isPending}
                        onWrite={() => retry.mutate(null)}
                      >
                        全部重试
                      </ModelAction>
                    )}
                  </div>
                  {d.pages.map((p) => (
                    <PageLine key={p.id} page={p}>
                      {p.retryable && (
                        // A retry sets the crawl going again, so the pages still to read are read too.
                        <ModelAction
                          feature="crawl"
                          modelIds={[...c.modelIds, p.kind.startsWith("enrich_") ? null : c.modelConfigId]}
                          disabled={retry.isPending}
                          onWrite={() => retry.mutate(p.id)}
                        >
                          重试
                        </ModelAction>
                      )}
                    </PageLine>
                  ))}
                  <Pages page={page} total={d.pageTotal} onPage={setPage} />
                </section>
              )}
              {c.pages + c.remaining > 0 && <AllPages id={id} total={c.pages + c.remaining} />}
              {d.runs.length > 0 && (
                <Collapsible>
                  <CollapsibleTrigger>运行记录</CollapsibleTrigger>
                  <CollapsibleContent>
                    {d.runs.map((r, n) => (
                      <p key={n} className="mt-2 text-xs text-muted-foreground">
                        {day(r.startedAt)} {time(r.startedAt)} —{" "}
                        {r.endedAt ? `${day(r.endedAt)} ${time(r.endedAt)}` : "进行中"} · {r.appVersion}
                      </p>
                    ))}
                  </CollapsibleContent>
                </Collapsible>
              )}
            </>
          )}
        </DialogBody>
        {d && (
          <DialogFooter className="flex-wrap">
            {desktop && (
              <Button variant="quiet" disabled={exported.isPending} onClick={() => exported.mutate()}>
                导出这次整理的日志
              </Button>
            )}
            {exported.data && <span className="text-sm text-muted-foreground">已导出</span>}
            <ErrorAlert error={exported.error ?? remove.error} />
            <Confirm
              trigger={
                <Button variant="ghost" className="ml-auto text-destructive" disabled={remove.isPending}>
                  删除这次整理
                </Button>
              }
              message="删除这次整理？运行记录、读过的页面和尚未处理的候选会一起删除；已接受的导师不受影响。"
              action="删除"
              onConfirm={() => remove.mutate()}
            />
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Figure({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 font-medium break-words tabular-nums">{children}</dd>
    </div>
  );
}

/** "12,345 Token，约 0.12 元": the cost at the models' prices now, where they are filled in. */
function spent(t: TokenTotals): string {
  const costs = (["cny", "usd"] as const).flatMap((currency) => {
    const amount = t.estimatedCost[currency];
    return amount === null ? [] : [money(amount, currency, { about: true })];
  });
  return [`${(t.input + t.output).toLocaleString()} Token`, ...costs].join("，");
}

/** "1 小时 5 分钟": all the runs together, the one going on until now. */
function elapsed(runs: CrawlRun[], now: number): string {
  const ms = runs.reduce((sum, r) => sum + Math.max(0, (r.endedAt ?? now) - r.startedAt), 0);
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "不到 1 分钟";
  const hours = Math.floor(minutes / 60);
  return hours > 0 ? `${hours} 小时 ${minutes % 60} 分钟` : `${minutes} 分钟`;
}

/**
 * docs/design.md#导师: the school and college the crawl found, written as the user corrects them,
 * which its candidates still to review follow.
 */
function CrawlUnit({ crawl: c, onEditing }: { crawl: CrawlSummary; onEditing: (editing: boolean) => void }) {
  const client = useQueryClient();
  const [form, setForm] = useState<{ university: string; school: string } | null>(null);
  const edit = (next: typeof form) => {
    setForm(next);
    onEditing(next !== null);
  };
  const save = useMutation({
    mutationFn: (unit: { university: string; school: string }) =>
      call("setCrawlUnit", { id: c.id, university: unit.university, school: unit.school.trim() || null }),
    onSuccess: () => {
      edit(null);
      refreshCrawls(client);
    },
  });
  if (!form) {
    const unit = c.university && (c.school ? `${c.university} ${c.school}` : `${c.university}（全校）`);
    return (
      <p className="flex flex-wrap items-center gap-x-2">
        {unit ? `学校和学院：${unit}` : <span className="text-muted-foreground">未识别出学校和学院</span>}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => edit({ university: c.university ?? "", school: c.school ?? "" })}
        >
          {unit ? "修改" : "填写"}
        </Button>
      </p>
    );
  }
  return (
    <form
      className="mt-2 space-y-3 rounded-lg border border-border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(form);
      }}
    >
      <div className="grid grid-cols-2 gap-3 phone:grid-cols-1">
        <Field label="学校" id="crawl-university">
          <Input
            id="crawl-university"
            value={form.university}
            onChange={(e) => setForm({ ...form, university: e.target.value })}
          />
        </Field>
        <Field label="学院（全校的名录不填）" id="crawl-school">
          <Input id="crawl-school" value={form.school} onChange={(e) => setForm({ ...form, school: e.target.value })} />
        </Field>
      </div>
      <p className="text-xs text-muted-foreground">
        这次整理中尚未审核的候选一并修改，写着其他学校、学院的不变；已接受的导师不改。
      </p>
      <ErrorAlert error={save.error} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" disabled={save.isPending} onClick={() => edit(null)}>
          取消
        </Button>
        <Button type="submit" disabled={!form.university.trim() || save.isPending}>
          保存
        </Button>
      </div>
    </form>
  );
}

const PAGE_KINDS: Record<PageKind, string> = {
  entry: "入口",
  list: "名单",
  profile: "个人页",
  enrich_profile: "补全",
  enrich_child: "补全",
};

function PageLine({ page: p, children }: { page: CrawlPage; children?: ReactNode }) {
  const failed = p.state === "done" && p.status !== "success";
  return (
    <div className="flex items-start gap-2 rounded-md bg-muted p-3">
      <div className="min-w-0 grow">
        <p className="break-all select-text">{p.url}</p>
        <p className={`mt-1 ${failed ? "text-warning" : "text-muted-foreground"}`}>
          {PAGE_KINDS[p.kind]} ·{" "}
          {p.state === "queued" ? "待读取" : p.state === "running" ? "正在读取" : (p.error?.message ?? "已读取")}
        </p>
        {failed && p.error && <FailureDetails failure={p.error} />}
      </div>
      {children}
    </div>
  );
}

/** Every page the crawl has read or is to read, fetched once opened. */
function AllPages({ id, total }: { id: number; total: number }) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(1);
  const pages = useQuery({
    queryKey: ["getCrawl", id, page, false],
    queryFn: () => call("getCrawl", { id, page, failed: false }),
    enabled: open,
    refetchInterval: 2000,
    placeholderData: keepPreviousData,
  });
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger>全部页面 · {total} 页</CollapsibleTrigger>
      <CollapsibleContent>
        <div className="space-y-2 pt-2">
          <ErrorAlert error={pages.error} />
          {pages.data?.pages.map((p) => (
            <PageLine key={p.id} page={p} />
          ))}
          <Pages page={page} total={pages.data?.pageTotal ?? 0} onPage={setPage} />
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function Pages(props: { page: number; total: number; onPage: (page: number) => void }) {
  return (
    <div className="mt-3 flex justify-end empty:hidden">
      <Pager {...props} />
    </div>
  );
}
