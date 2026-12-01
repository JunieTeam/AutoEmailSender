import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Link, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { cn } from "cn";
import { Inbox, SearchX } from "lucide-react";
import { BackButton } from "@/back";
import { Loading } from "@/components/loading";
import { Notice } from "@/components/notice";
import { ErrorAlert, FailureNote } from "@/components/failure";
import { type ReactNode, useEffect, useState } from "react";
import { call, failureOf } from "@/api/call";
import type {
  CandidateCounts,
  CandidateFilter,
  CandidatePage,
  CandidateRow,
  CandidateSelection,
  Decisions,
  EnrichPlan,
} from "@/api/types";
import { BatchBar } from "@/components/batch-bar";
import { IntakeChoices, IntakeSummary } from "@/components/intake-choices";
import { Missing, refreshMentors, placeOf } from "@/components/mentor";
import { useLastPage } from "@/components/mentor-table";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Segments } from "@/components/ui/segments";
import { Checkbox } from "@/components/ui/checkbox";
import { PillSelect } from "@/components/ui/pill";
import { day, time } from "@/format";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { useKeptScroll } from "@/kept-scroll";
import { COMPACT } from "@/layout";
import { pageKey } from "@/page-keys";
import { SearchBox } from "@/components/search-box";
import { crawlName, refreshCrawls, Pages } from "@/pages/crawls";
import { ENRICH_FIELDS, SkippedEnrich, EnrichCandidatesDialog } from "@/pages/enrich";
import { findSearch } from "@/pages/find-search";

const FILTERS = {
  all: "全部",
  new: "新导师",
  supplement: "可补充已有导师",
  maybe: "可能是同一位",
  missing_email: "缺邮箱",
} as const;

const EMPTY: Decisions = { take: [], matches: [], restore: [] };

const COUNTS: Record<CandidateFilter, keyof CandidateCounts> = {
  all: "all",
  new: "new",
  supplement: "supplement",
  maybe: "maybe",
  missing_email: "missingEmail",
};

export function Candidates() {
  const s = useSearch({ from: "/find" });
  const navigate = useNavigate({ from: "/find" });
  const router = useRouter();
  const client = useQueryClient();
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [enrich, setEnrich] = useState<number[] | null>(null);
  const [enrichResult, setEnrichResult] = useState<EnrichPlan | null>(null);
  const [review, setReview] = useState<number[] | null>(null);
  const [choices, setChoices] = useState<Record<number, Decisions>>({});
  const [error, setError] = useState<unknown>(null);
  const selection: CandidateSelection = {
    crawlId: s.crawl ?? null,
    filter: s.filter,
    processed: s.processed,
    keyword: s.keyword,
  };
  const q = { ...selection, page: s.page };
  // Ticks belong to one filter: changing it, including by going back, starts over; pages keep them.
  const criteria = JSON.stringify(selection);
  const [shownCriteria, setShownCriteria] = useState(criteria);
  if (shownCriteria !== criteria) {
    setShownCriteria(criteria);
    setSelected(new Set());
  }
  const list = useQuery({
    queryKey: ["listCandidates", q],
    queryFn: () => call("listCandidates", q),
    refetchInterval: 3000,
    placeholderData: keepPreviousData,
  });
  // The lines of the filter or page before stay on show, with its counts, until these arrive; they
  // are not opened, moved through or ticked meanwhile.
  const waiting = list.isPlaceholderData;
  const scroller = useKeptScroll<HTMLDivElement>(list, JSON.stringify(q));
  // `turn` picks the page and the candidate on it; the list finding its page gone meanwhile does not
  // move first.
  const [turning, setTurning] = useState(false);
  useLastPage(list.isSuccess && !list.isFetching && !turning ? list.data.total : undefined, s.page, (page) =>
    navigate({ search: (old) => ({ ...old, page, candidate: undefined }), replace: true }),
  );
  const crawls = useQuery({
    queryKey: ["crawlOptions"],
    queryFn: () => call("crawlOptions", {}),
  });
  // docs/design.md: candidates from an Agent are marked, the app did not read their pages itself.
  const agentCrawls = new Set(crawls.data?.filter((c) => c.kind === "agent").map((c) => c.id));
  const items = list.data?.candidates ?? [];
  const total = list.data?.total ?? 0;
  const current = s.candidate ?? (waiting ? undefined : items[0]?.id);
  useEffect(() => {
    const compact = matchMedia(COMPACT);
    function openFirst() {
      if (!s.candidate && current !== undefined && !compact.matches)
        void navigate({ search: (old) => ({ ...old, candidate: current }), replace: true });
    }
    openFirst();
    compact.addEventListener("change", openFirst);
    return () => compact.removeEventListener("change", openFirst);
  }, [current, s.candidate, navigate]);
  /**
   * docs/ui.md#交互: a candidate opened over the list is a step that going back undoes; one opened
   * beside the list, or moved on to from the one before, is not.
   */
  function choose(candidate: number | undefined, step = matchMedia(COMPACT).matches) {
    void navigate({ search: (old) => ({ ...old, candidate }), replace: !step });
  }
  /** Whether the user is still where `s` has them: on the same filter, page and candidate. */
  const unmoved = (old: typeof router.state.location.search) =>
    old.crawl === s.crawl &&
    old.filter === s.filter &&
    old.processed === s.processed &&
    old.keyword === s.keyword &&
    old.page === s.page &&
    old.candidate === s.candidate;
  /**
   * Shows a page of the list as it is now, and on it the candidate `pick` chooses; unless the user
   * has turned elsewhere meanwhile, as to another page, filter or candidate, which stays.
   */
  function turn(page: number, pick: (shown: CandidatePage) => number | undefined) {
    setTurning(true);
    const next = { ...q, page };
    void client.fetchQuery({ queryKey: ["listCandidates", next], queryFn: () => call("listCandidates", next) }).then(
      (shown) => {
        // One emptied since, as by reviewing the last one on it: the page before, at its end.
        if (shown.candidates.length === 0 && page > 1) {
          turn(page - 1, (before) => before.candidates.at(-1)?.id);
          return;
        }
        const { location } = router.state;
        if (location.pathname === "/find" && unmoved(location.search))
          void navigate({ search: (old) => ({ ...old, page, candidate: pick(shown) }), replace: true });
        setTurning(false);
      },
      (e: unknown) => {
        setTurning(false);
        setError(e);
      },
    );
  }
  function move(delta: number) {
    if (waiting) return;
    const next = items[items.findIndex((c) => c.id === current) + delta];
    if (next) choose(next.id, false);
    else if (delta > 0 && s.page * 50 < total) turn(s.page + 1, (shown) => shown.candidates[0]?.id);
    else if (delta < 0 && s.page > 1) turn(s.page - 1, (shown) => shown.candidates.at(-1)?.id);
  }
  /**
   * docs/ui.md#找导师: notes where the candidate stands as the user reviews them, since the list may
   * be read again before the review returns. Once reviewed, the one after takes their place on the
   * list, from the next page too; after the last one, the one before.
   */
  function reviewing(id: number) {
    const index = items.findIndex((c) => c.id === id);
    return () => {
      refreshCrawls(client);
      turn(s.page, (shown) => (shown.candidates[index] ?? shown.candidates.at(-1))?.id);
    };
  }
  useEffect(() => {
    function key(e: KeyboardEvent) {
      const pressed = pageKey(e);
      if (pressed === "j" || pressed === "k") {
        e.preventDefault();
        move(pressed === "j" ? 1 : -1);
      }
    }
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  });
  const tickAll = useMutation({
    mutationFn: (asked: { selection: CandidateSelection; from: ReadonlySet<number> }) =>
      call("listCandidateIds", asked.selection),
    // Only over the ticks it was asked from: ticking or unticking while it ran replaced them.
    onSuccess: (ids, { from }) => setSelected((old) => (old === from ? new Set(ids) : old)),
  });
  const reject = useMutation({
    mutationFn: (ids: number[]) => call("rejectCandidates", { ids }),
    // Only these: others may have been ticked while it ran.
    onSuccess: (_, ids) => {
      const gone = new Set(ids);
      setSelected((old) => new Set([...old].filter((id) => !gone.has(id))));
      refreshCrawls(client);
    },
  });
  const change = (part: Partial<typeof s>) => {
    void navigate({ search: (old) => ({ ...old, ...part, page: 1, candidate: undefined }), replace: true });
  };
  const tick = (id: number, ticked: boolean) =>
    setSelected((old) => {
      const next = new Set(old);
      if (ticked) next.add(id);
      else next.delete(id);
      return next;
    });
  const chosen = s.candidate !== undefined;
  const all = total > 0 && selected.size === total;
  return (
    <>
      <div className={`shrink-0 space-y-3 px-6 pb-3 phone:px-4 ${chosen ? "compact:hidden" : ""}`}>
        <div className="flex flex-wrap items-center gap-2">
          <Segments
            label="候选分类"
            value={s.filter}
            options={Object.entries(FILTERS).map(([value, label]) => {
              const filter = findSearch({ filter: value }).filter;
              return [
                filter,
                <>
                  {label}
                  {list.data && (
                    <span className="text-xs text-faint tabular-nums">{list.data.counts[COUNTS[filter]]}</span>
                  )}
                </>,
              ] as const;
            })}
            onChange={(filter) => change({ filter })}
          />
          <div className="grow" />
          <SearchBox
            label="搜索候选"
            placeholder="搜索姓名、单位、研究方向或邮箱"
            className="w-80 phone:order-last phone:w-full"
            value={s.keyword ?? ""}
            onChange={(keyword) => change({ keyword: keyword || undefined })}
          />
          <PillSelect
            label="整理记录"
            options={[
              [undefined, "不限"],
              ...(crawls.data ?? []).map(
                (c) => [c.id, `${day(c.createdAt)} ${time(c.createdAt)} · ${crawlName(c)}`] as const,
              ),
            ]}
            value={s.crawl}
            active={s.crawl !== undefined}
            onChange={(crawl) => change({ crawl })}
          />
          <Button
            variant={s.processed ? "quiet" : "ghost"}
            aria-pressed={s.processed}
            onClick={() => change({ processed: !s.processed })}
          >
            {s.processed ? "返回待审核" : "已处理"}
          </Button>
        </div>
        {enrichResult && (
          <p role="status" className="text-sm text-muted-foreground">
            已安排补全 {enrichResult.ids.length} 位<SkippedEnrich plan={enrichResult} />
          </p>
        )}
        <ErrorAlert error={list.error ?? crawls.error ?? error} />
      </div>
      {list.isPending ? (
        <Loading />
      ) : total === 0 ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 phone:px-4">
          {s.filter !== "all" || s.crawl !== undefined || s.keyword !== undefined ? (
            <Notice icon={SearchX} title="无符合条件的候选" detail="可更换筛选条件查看" />
          ) : s.processed ? (
            <Notice icon={Inbox} title="尚无已处理的候选" detail="接受或拒绝后的候选会列在这里" />
          ) : (
            <Notice
              icon={Inbox}
              title="尚无候选"
              detail="智能整理找到的导师先列在这里，审核后加入导师列表"
              actions={<Button onClick={() => change({ tab: "crawl" })}>开始智能整理</Button>}
            />
          )}
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(280px,360px)_minmax(0,1fr)] border-t border-border compact:grid-cols-1">
          <section
            className={`relative flex min-h-0 flex-col border-r border-border compact:border-0 ${chosen ? "compact:hidden" : ""}`}
          >
            {!s.processed && (
              <label className="flex min-h-11 shrink-0 cursor-pointer items-center gap-2 px-5 text-sm">
                <Checkbox
                  checked={all}
                  indeterminate={selected.size > 0 && !all}
                  // The count on show is the filter's before until its list arrives; the ids would be the new one's.
                  disabled={tickAll.isPending || waiting}
                  onCheckedChange={(checked) =>
                    checked ? tickAll.mutate({ selection, from: selected }) : setSelected(new Set())
                  }
                />
                全选筛出的 {total.toLocaleString()} 位
              </label>
            )}
            <div ref={scroller} className="min-h-0 flex-1 space-y-[3px] overflow-y-auto px-2 pb-24">
              {items.map((c) => (
                <CandidateLine
                  key={c.id}
                  candidate={c}
                  current={c.id === current}
                  agent={c.crawlId !== null && agentCrawls.has(c.crawlId)}
                  ticked={c.review === "pending" ? selected.has(c.id) : null}
                  selectable={!waiting}
                  onTick={(ticked) => tick(c.id, ticked)}
                  onChoose={() => choose(c.id)}
                />
              ))}
              <Pages
                page={s.page}
                total={total}
                onPage={(page) =>
                  void navigate({ search: (old) => ({ ...old, page, candidate: undefined }), replace: true })
                }
              />
            </div>
            {!s.processed && (
              <BatchBar
                count={selected.size}
                errors={[
                  ...(tickAll.error ? [{ lead: "未能全选：", failure: failureOf(tickAll.error) }] : []),
                  ...(reject.error ? [{ lead: "未能拒绝：", failure: failureOf(reject.error) }] : []),
                ]}
                onClear={() => {
                  setSelected(new Set());
                  for (const action of [tickAll, reject]) if (!action.isPending) action.reset();
                }}
              >
                <Button size="sm" onClick={() => setReview([...selected])}>
                  接受
                </Button>
                <Button size="sm" variant="quiet" onClick={() => setEnrich([...selected])}>
                  补全
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={reject.isPending}
                  onClick={() => reject.mutate([...selected])}
                >
                  拒绝
                </Button>
              </BatchBar>
            )}
          </section>
          {current === undefined ? (
            <section className="compact:hidden" />
          ) : (
            <CandidatePane
              key={current}
              id={current}
              row={items.find((c) => c.id === current)}
              agent={items.some((c) => c.id === current && c.crawlId !== null && agentCrawls.has(c.crawlId))}
              chosen={chosen}
              decisions={choices[current] ?? EMPTY}
              onChange={(next) =>
                setChoices((previous) => ({
                  ...previous,
                  [current]: typeof next === "function" ? next(previous[current] ?? EMPTY) : next,
                }))
              }
              onBack={() => choose(undefined, false)}
              onMove={move}
              onReview={() => reviewing(current)}
              onEnrich={() => setEnrich([current])}
            />
          )}
        </div>
      )}
      {enrich && (
        <EnrichCandidatesDialog
          ids={enrich}
          onClose={() => setEnrich(null)}
          onDone={(result) => {
            setEnrichResult(result);
            setEnrich(null);
            setSelected(new Set());
            refreshCrawls(client);
          }}
        />
      )}
      {review && (
        <ReviewDialog
          ids={review}
          initialDecisions={review.length === 1 && review[0] !== undefined ? (choices[review[0]] ?? EMPTY) : EMPTY}
          onClose={() => setReview(null)}
          onDone={() => {
            setSelected(new Set());
            setReview(null);
            refreshCrawls(client);
            refreshMentors(client);
          }}
        />
      )}
    </>
  );
}

/** docs/ui.md#找导师: what to look out for in a candidate, written at the end of their line. */
function flags(c: CandidateRow, agent: boolean): [string, string][] {
  const all: [boolean, string, string][] = [
    [c.category === "supplement", "可补充", "text-brand-text"],
    [c.category === "maybe", "可能是同一位", "text-warning"],
    [c.recognized.length > 0, "从图片识别", "text-warning"],
    [agent, "Agent 提交", "text-muted-foreground"],
    [c.enrich === "queued" || c.enrich === "running", "补全中", "text-muted-foreground"],
  ];
  return all.filter(([on]) => on).map(([, label, tone]) => [label, tone]);
}

function CandidateLine({
  candidate: c,
  current,
  agent,
  ticked,
  selectable,
  onTick,
  onChoose,
}: {
  candidate: CandidateRow;
  current: boolean;
  agent: boolean;
  /** None among those already reviewed, which are not ticked. */
  ticked: boolean | null;
  selectable: boolean;
  onTick: (ticked: boolean) => void;
  onChoose: () => void;
}) {
  const marks: [string, string][] =
    ticked === null ? [[c.review === "rejected" ? "已拒绝" : "已接受", "text-muted-foreground"]] : flags(c, agent);
  return (
    <div className={`flex animate-fade-in items-start rounded-md ${current ? "bg-selected" : "hover:bg-muted"}`}>
      {ticked !== null && (
        <label className="flex min-h-[58px] min-w-10 shrink-0 cursor-pointer items-center justify-center">
          <Checkbox aria-label={`选择${c.name}`} checked={ticked} disabled={!selectable} onCheckedChange={onTick} />
        </label>
      )}
      <button
        className={`min-w-0 grow py-2.5 pr-3 text-left ${ticked === null ? "pl-3" : ""}`}
        aria-current={current}
        onClick={onChoose}
      >
        <span className="flex items-baseline gap-2">
          <span className="truncate font-medium">{c.name}</span>
          {c.affiliation?.title && (
            <span className="min-w-0 truncate text-xs text-muted-foreground">{c.affiliation.title}</span>
          )}
          <span className="grow" />
          {marks.map(([label, tone]) => (
            <span key={label} className={`shrink-0 text-xs ${tone}`}>
              {label}
            </span>
          ))}
        </span>
        <span className="mt-0.5 block truncate text-sm text-muted-foreground">
          {c.emails.length > 0 ? c.emails.join("、") : <span className="text-warning">缺邮箱</span>}
        </span>
      </button>
    </div>
  );
}

/** docs/ui.md#找导师: one candidate beside the list, or over it in a narrow window, to accept or reject. */
function CandidatePane({
  id,
  row,
  agent,
  chosen,
  decisions,
  onChange,
  onBack,
  onMove,
  onReview,
  onEnrich,
}: {
  id: number;
  /** Their line on the list, which tells what kind of candidate they are. */
  row: CandidateRow | undefined;
  agent: boolean;
  /** Whether the user chose them, which a narrow window then shows in place of the list. */
  chosen: boolean;
  decisions: Decisions;
  onChange: (next: Decisions | ((previous: Decisions) => Decisions)) => void;
  onBack: () => void;
  onMove: (delta: number) => void;
  /** Called as the user accepts or rejects them; what it returns, once that is done. */
  onReview: () => () => void;
  onEnrich: () => void;
}) {
  const client = useQueryClient();
  const detail = useQuery({
    queryKey: ["getCandidate", id],
    queryFn: () => call("getCandidate", { id }),
    // What enrichment finds fills them in meanwhile.
    refetchInterval: (query) =>
      query.state.data?.enrich === "queued" || query.state.data?.enrich === "running" ? 3000 : false,
  });
  const d = detail.data;
  const pending = d?.review === "pending";
  const preview = useQuery({
    queryKey: ["previewCandidates", [id], decisions] as const,
    queryFn: () => call("previewCandidates", { ids: [id], decisions }),
    enabled: pending,
    // Another choice keeps this candidate's preview in place; another candidate starts afresh.
    placeholderData: (previous, last) => (last?.queryKey[1][0] === id ? previous : undefined),
  });
  const accept = useMutation({
    mutationFn: () => call("acceptCandidates", { ids: [id], decisions }),
    onMutate: onReview,
    onSuccess: (r, _, next) => {
      refreshMentors(client);
      if (r.accepted > 0) next();
      else void preview.refetch();
    },
  });
  const reject = useMutation({
    mutationFn: () => call("rejectCandidates", { ids: [id] }),
    onMutate: onReview,
    onSuccess: (_r, _, next) => next(),
  });
  // One review at a time: the first to land would decide it, and each would move on.
  const reviewing = accept.isPending || reject.isPending;
  const pane = `flex min-h-0 min-w-0 flex-col ${chosen ? "" : "compact:hidden"}`;
  const back = <BackButton up={onBack} className="-ml-2 hidden compact:inline-flex" />;
  if (!d)
    return (
      <section className={pane}>
        <div className="px-6 pt-4 phone:px-3">{back}</div>
        {detail.error ? <Notice title="候选未能加载" failure={failureOf(detail.error)} /> : <Loading />}
      </section>
    );
  const f = d.fields;
  const issue = row?.issue ?? preview.data?.errors[0]?.reason;
  const kind = pending
    ? row && row.category !== "all" && row.category !== "missing_email" && FILTERS[row.category]
    : d.review === "rejected"
      ? "已拒绝"
      : "已接受";
  return (
    <section className={pane}>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <header className="flex items-start gap-1 px-6 pt-5 phone:px-3">
          {back}
          <div className="min-w-0 grow">
            <h2 className="text-xl font-semibold break-words select-text">{f.name}</h2>
            <p className="mt-1 text-sm text-muted-foreground empty:hidden">
              {[kind, agent && "Agent 提交", f.aliases.length > 0 && `又名 ${f.aliases.join("、")}`]
                .filter(Boolean)
                .join(" · ")}
            </p>
          </div>
        </header>
        <div className="space-y-5 px-6 py-4 text-sm phone:px-3">
          {d.note && <p className="rounded-md bg-warning-soft p-3 break-words text-warning">Agent 说明：{d.note}</p>}
          <dl className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-4 gap-y-3 select-text">
            <Fact label="单位">
              {f.affiliations.length > 0 ? (
                f.affiliations.map((a, n) => <p key={n}>{[placeOf(a), a.title].filter(Boolean).join(" · ")}</p>)
              ) : (
                <Missing>未填写</Missing>
              )}
            </Fact>
            <Fact label="邮箱">
              {f.emails.length > 0 ? (
                f.emails.map((m) => <p key={m}>{m}</p>)
              ) : (
                <span className="text-warning">缺邮箱</span>
              )}
            </Fact>
            <Fact label="研究方向">
              {f.research ? <p className="whitespace-pre-wrap">{f.research}</p> : <Missing>未填写</Missing>}
            </Fact>
            {f.homepages.length > 0 && (
              <Fact label="主页">
                {f.homepages.map((url) => (
                  <WebLink key={url} url={url} />
                ))}
              </Fact>
            )}
            {d.papers.length > 0 && (
              <Fact label="代表论文">
                {d.papers.map((p, n) => (
                  <p key={n}>{p}</p>
                ))}
              </Fact>
            )}
            {d.sourceUrl && (
              <Fact label="来源页">
                <WebLink url={d.sourceUrl} />
              </Fact>
            )}
          </dl>
          {d.recognized.length > 0 && (
            <p className="text-warning">{d.recognized.join("、")} 是从图片识别的，可能认错字母，请打开来源页核对</p>
          )}
          {(d.enrich === "queued" || d.enrich === "running") && (
            <p role="status" className="text-muted-foreground">
              正在补全…
            </p>
          )}
          {d.enrichChanges.length > 0 && (
            <p className="text-brand-text">
              补到了{[...new Set(d.enrichChanges.map((v) => ENRICH_FIELDS[v.field]))].join("、")}
            </p>
          )}
          {d.enrichError && <FailureNote failure={d.enrichError} lead="未补到：" className="text-warning" />}
          {pending && preview.data && (
            <div className={preview.isPlaceholderData ? "pointer-events-none opacity-50" : undefined}>
              <IntakeChoices
                preview={preview.data}
                decisions={decisions}
                onChange={onChange}
                source="候选"
                numbered={false}
              />
            </div>
          )}
          {pending && issue && <p className="text-warning">{issue}</p>}
          {accept.data?.accepted === 0 && (
            <p role="status" className="text-warning">
              {preview.data?.trashed.length
                ? "回收站中的导师默认跳过，选择“恢复并更新”后才能接受"
                : "未能接受，请查看上面的原因"}
            </p>
          )}
          {d.evidence.length > 0 && (
            <Collapsible>
              <CollapsibleTrigger>来源与邮箱证据 · {d.evidence.length} 页</CollapsibleTrigger>
              <CollapsibleContent>
                {d.evidence.map((e, n) => (
                  <div key={n} className="mt-2 break-words text-muted-foreground">
                    <WebLink url={e.url} className="text-xs" />
                    <p>
                      {e.name} ·{" "}
                      {e.emails.map((m) => (e.recognized.includes(m) ? `${m}（从图片识别）` : m)).join("、") ||
                        "未找到可确认归属的邮箱"}
                    </p>
                    {e.research && <p>{e.research}</p>}
                  </div>
                ))}
              </CollapsibleContent>
            </Collapsible>
          )}
        </div>
      </div>
      <footer className="flex flex-wrap items-center gap-2 border-t border-border px-6 py-3 phone:px-3">
        {pending ? (
          <>
            <Button
              disabled={!!issue || !preview.data || preview.isPlaceholderData || reviewing}
              onClick={() => accept.mutate()}
            >
              {row?.category === "supplement" ? "补充" : "接受"}
            </Button>
            <Button variant="ghost" disabled={reviewing} onClick={() => reject.mutate()}>
              拒绝
            </Button>
            {(f.emails.length === 0 || !f.research) && (
              <Button variant="quiet" disabled={reviewing} onClick={onEnrich}>
                补全
              </Button>
            )}
          </>
        ) : (
          d.review !== "rejected" &&
          d.mentorId !== null && (
            <Link to="/mentors/$mentorId" params={{ mentorId: d.mentorId }} className="text-sm text-brand-text">
              查看导师
            </Link>
          )
        )}
        <span className="grow" />
        <Button variant="ghost" className="hidden compact:inline-flex" onClick={() => onMove(-1)}>
          上一位
        </Button>
        <Button variant="ghost" className="hidden compact:inline-flex" onClick={() => onMove(1)}>
          下一位
        </Button>
        <ErrorAlert error={accept.error ?? reject.error} />
      </footer>
    </section>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 space-y-1 break-words">{children}</dd>
    </>
  );
}

function ReviewDialog({
  ids,
  initialDecisions,
  onClose,
  onDone,
}: {
  ids: number[];
  initialDecisions: Decisions;
  onClose: () => void;
  onDone: () => void;
}) {
  const [decisions, setDecisions] = useState<Decisions>(initialDecisions);
  const preview = useQuery({
    queryKey: ["previewCandidates", ids, decisions],
    queryFn: () => call("previewCandidates", { ids, decisions }),
    placeholderData: keepPreviousData,
  });
  const accept = useMutation({
    mutationFn: () => call("acceptCandidates", { ids, decisions }),
    onSuccess: (r) => {
      if (r.skipped > 0) {
        void preview.refetch();
        setResult(`已接受 ${r.accepted} 位，另有 ${r.skipped} 位尚未接受，请查看原因`);
      } else {
        onDone();
      }
    },
  });
  const [result, setResult] = useState("");
  return (
    <Dialog
      open
      onOpenChange={(open, event) => {
        if (!open && !accept.isPending && event.reason !== "outside-press" && event.reason !== "escape-key") onClose();
      }}
      unsaved={decisions !== initialDecisions && !accept.isPending}
    >
      <DialogContent className="w-[920px]">
        <DialogHeader>接受候选 · {ids.length} 位</DialogHeader>
        <DialogBody className={`space-y-4 ${preview.isPlaceholderData ? "pointer-events-none opacity-50" : ""}`}>
          <p className="text-sm text-muted-foreground">
            只补充资料，空项不会清除本地内容。资料不同的默认保留本地，缺邮箱也可接受。
          </p>
          {preview.data && (
            <>
              <IntakeSummary preview={preview.data} />
              <IntakeChoices preview={preview.data} decisions={decisions} onChange={setDecisions} source="候选" />
              {preview.data.errors.map((e) => (
                <p key={e.row} className="text-sm text-warning">
                  第 {e.row} 位：{e.reason}
                </p>
              ))}
              {preview.data.trashed.length > 0 && (
                <p className="text-sm text-warning">回收站中的导师默认跳过，选择“恢复并更新”后才能接受</p>
              )}
            </>
          )}
          {result && (
            <p role="status" className="text-sm text-warning">
              {result}
            </p>
          )}
          <ErrorAlert error={preview.error ?? accept.error} />
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={accept.isPending} onClick={onClose}>
            关闭
          </Button>
          <Button
            disabled={
              !preview.data ||
              preview.isPlaceholderData ||
              accept.isPending ||
              ids.length === preview.data.errors.length
            }
            onClick={() => accept.mutate()}
          >
            {accept.isPending ? "正在接受…" : "接受所选候选"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function WebLink({ url, className }: { url: string; className?: string }) {
  return (
    <a
      href={url}
      className={cn("block break-all text-brand-text hover:underline", className)}
      onClick={(e) => {
        e.preventDefault();
        void openUrl(url);
      }}
    >
      {url}
    </a>
  );
}
