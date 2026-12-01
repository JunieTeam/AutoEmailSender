import { findSearch } from "@/pages/find-search";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { Download, MoreHorizontal, Plus, SearchX, Trash2, UsersRound } from "lucide-react";
import { BackButton } from "@/back";
import { type ReactElement, useState } from "react";
import { call, failureOf } from "@/api/call";
import type { ContactStatus, Imported, MentorFilter, MentorSort, ReplyOutcomeFilter, Scope, Kind } from "@/api/types";
import { BatchBar, Confirm } from "@/components/batch-bar";
import { EMPTY_FORM, MentorDialog } from "@/components/mentor-dialog";
import { MergeDialog } from "@/components/merge-dialog";
import { ImportDialog } from "@/components/import-dialog";
import { ExportDialog } from "@/components/export-dialog";
import { MENU_ITEM, Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { dropDrafts, OUTCOME_ORDER, OUTCOMES, refreshMentors } from "@/components/mentor";
import { MentorTable, Pager, pageParam, useLastPage } from "@/components/mentor-table";
import { AddTagButton, useAddTag } from "@/components/tags";
import { CreateTaskDialog } from "@/components/create-task";
import { MatchingDialog, MatchingProgress } from "@/components/matching";
import { AiIcon } from "@/components/ai-writing";
import { EnrichMentorsDialog } from "@/pages/enrich";
import { Checkbox } from "@/components/ui/checkbox";
import { NumberField } from "@/components/ui/number-field";
import { PillSelect } from "@/components/ui/pill";
import { Loading } from "@/components/loading";
import { Notice } from "@/components/notice";
import { Button, buttonVariants } from "@/components/ui/button";
import { SearchBox } from "@/components/search-box";
import { Segments } from "@/components/ui/segments";
import { type FilterSearch, filterOf, filterSearch, filtered, MentorFilters } from "@/components/mentor-filters";
import { desktop } from "@/host";
import { useKeptScroll } from "@/kept-scroll";

const STATUSES: [ContactStatus | undefined, string][] = [
  [undefined, "全部"],
  ["none", "未联系"],
  ["contacted", "已联系"],
  ["replied", "已回复"],
  ["bounced", "退信"],
];

const SORTS: [MentorSort, string][] = [
  ["added", "最近添加"],
  ["match", "匹配度"],
];

export type MentorSearch = FilterSearch & {
  /** The latest added first when left out. */
  sort?: "match";
  status?: ContactStatus;
  outcome?: ReplyOutcomeFilter;
  q?: string;
  page?: number;
  unansweredDays?: number;
  opened?: boolean;
};

const OUTCOME_FILTERS: [ReplyOutcomeFilter, string][] = [
  ...OUTCOME_ORDER.map((o): [ReplyOutcomeFilter, string] => [o, OUTCOMES[o]]),
  ["unmarked", "未标出"],
];

/** The list's filters live in the URL so they survive going back; anything unexpected is dropped. */
export function mentorSearch(search: Record<string, unknown>): MentorSearch {
  const status = STATUSES.find(([s]) => s !== undefined && s === search.status)?.[0];
  const q = typeof search.q === "string" && search.q !== "" ? search.q : undefined;
  const days = Number(search.unansweredDays);
  return {
    ...filterSearch(search),
    sort: search.sort === "match" ? "match" : undefined,
    status,
    outcome: status === "replied" ? OUTCOME_FILTERS.find(([o]) => o === search.outcome)?.[0] : undefined,
    q,
    page: pageParam(search.page),
    unansweredDays: status === "contacted" && Number.isInteger(days) && days > 0 && days <= 36500 ? days : undefined,
    opened: status === "contacted" && typeof search.opened === "boolean" ? search.opened : undefined,
  };
}

/** The same mentors in the list and in an exported table. */
function listFilter(s: MentorSearch): MentorFilter {
  return {
    status: s.status,
    replyOutcome: s.outcome,
    keyword: s.q,
    unansweredDays: s.unansweredDays,
    opened: s.opened,
    ...filterOf(s),
  };
}

/** A page of the list, which a mentor opened from it also reads to find the next one. */
export function mentorPage(search: MentorSearch) {
  return {
    queryKey: ["listMentors", search],
    queryFn: () => call("listMentors", { ...listFilter(search), sort: search.sort, page: search.page ?? 1 }),
  };
}

export function MentorsPage() {
  const search = useSearch({ from: "/mentors" });
  const navigate = useNavigate({ from: "/mentors" });
  const page = search.page ?? 1;
  const query = useQuery({ ...mentorPage(search), placeholderData: keepPreviousData });
  const scroller = useKeptScroll<HTMLDivElement>(query);
  const total = query.data?.total ?? 0;
  const queryClient = useQueryClient();
  const [task, setTask] = useState<{ ids: number[]; kind: Kind } | null>(null);
  const [days, setDays] = useState(() => {
    const saved = Number(localStorage.getItem("unansweredDays"));
    return saved > 0 && saved <= 36500 && Number.isInteger(saved) ? saved : 7;
  });
  const [matching, setMatching] = useState<number[] | null>(null);
  const [enriching, setEnriching] = useState<number[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [imported, setImported] = useState<Imported | null>(null);
  const [exporting, setExporting] = useState<{ scope: Scope; sort?: MentorSort; count: number } | null>(null);
  // Ticks belong to one filter: changing it, including by going back, starts over.
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [merging, setMerging] = useState<[number, number] | null>(null);
  const [batchMore, setBatchMore] = useState(false);
  const [first, second] = selected;
  const filter = JSON.stringify(listFilter(search));
  const [shownFilter, setShownFilter] = useState(filter);
  if (shownFilter !== filter) {
    setShownFilter(filter);
    setSelected(new Set());
  }
  useLastPage(query.isSuccess && !query.isFetching ? query.data.total : undefined, page, (n) =>
    navigate({ search: (s) => ({ ...s, page: n > 1 ? n : undefined }), replace: true }),
  );
  const pageIds = query.data?.mentors.map((m) => m.id) ?? [];
  // Only once the whole page is ticked, as in the header, and while the page is that of the filter.
  const offerAll =
    !query.isPlaceholderData &&
    total > selected.size &&
    total > pageIds.length &&
    pageIds.length > 0 &&
    pageIds.every((id) => selected.has(id));
  const tickAll = useMutation({
    mutationFn: (asked: { filter: MentorFilter; from: ReadonlySet<number> }) => call("listMentorIds", asked.filter),
    // Only over the ticks it was asked from: ticking, unticking or changing the filter while it ran
    // replaced them, and the user's latest choice stands.
    onSuccess: (ids, { from }) => setSelected((s) => (s === from ? new Set(ids) : s)),
  });
  const addTag = useAddTag();
  const tracked = useQuery({
    queryKey: ["mentorFilterOptions"],
    queryFn: () => call("mentorFilterOptions", {}),
    select: (o) => o.tracked,
  }).data;
  const trash = useMutation({
    mutationFn: (ids: number[]) => call("trashMentors", { ids }),
    // Only these: others may have been ticked while it ran.
    onSuccess: (_, ids) => {
      const gone = new Set(ids);
      setSelected((s) => new Set([...s].filter((id) => !gone.has(id))));
      dropDrafts(queryClient, ids);
    },
    onSettled: () => refreshMentors(queryClient),
  });

  return (
    <div className="@container flex min-h-0 flex-1 flex-col">
      {/* docs/ui.md#布局: where the search box no longer fits beside the title, it takes a line of its own. */}
      <header className="flex items-center gap-4 px-7 pt-6 pb-4 phone:px-4 phone:pt-3.5 phone:pb-2.5 @max-[640px]:flex-wrap @max-[640px]:gap-y-2.5">
        <div className="shrink-0">
          <div className="flex items-center gap-1">
            <BackButton className="-ml-2 hidden phone:inline-flex" />
            <h1 className="text-2xl font-semibold phone:text-[22px]">导师</h1>
          </div>
          <p className="mt-0.5 text-sm text-muted-foreground">{query.data ? `共 ${total.toLocaleString()} 位` : " "}</p>
        </div>
        <div className="grow" />
        <SearchBox
          id="mentor-search"
          label="搜索导师"
          placeholder="搜索姓名、邮箱、单位、研究方向或备注"
          className="w-[360px] @max-[640px]:order-3 @max-[640px]:w-full"
          value={search.q ?? ""}
          onChange={(q) => navigate({ search: (s) => ({ ...s, q: q || undefined, page: undefined }), replace: true })}
        />
        <AddMentorMenu
          trigger={
            <Button aria-label="添加导师" className="phone:px-2.5">
              <Plus strokeWidth={1.6} />
              <span className="phone:hidden">添加导师</span>
            </Button>
          }
          align="end"
          onImport={() => setImporting(true)}
          onAdd={() => setAdding(true)}
        />
        {adding && (
          <MentorDialog
            title="添加导师"
            action="添加"
            initial={EMPTY_FORM}
            save={(form) => call("addMentor", form)}
            onSaved={({ id }) => {
              void queryClient.invalidateQueries({ queryKey: ["listMentors"] });
              void navigate({ to: "/mentors/$mentorId", params: { mentorId: id } });
            }}
            onClose={() => setAdding(false)}
          />
        )}
      </header>

      {importing && <ImportDialog onClose={() => setImporting(false)} onImported={setImported} />}
      {exporting && <ExportDialog {...exporting} onClose={() => setExporting(null)} />}
      {imported && (
        <p role="status" className="px-7 pb-3 text-sm text-muted-foreground phone:px-4">
          已新增 {imported.created} 位导师，更新 {imported.updated} 位导师
        </p>
      )}
      <div className="px-7 pb-3 phone:px-4 phone:pb-2.5">
        <Segments
          label="联系状态"
          value={search.status}
          options={STATUSES}
          onChange={(status) =>
            navigate({
              search: (s) => ({
                ...s,
                status,
                outcome: undefined,
                unansweredDays: undefined,
                opened: undefined,
                page: undefined,
              }),
              replace: true,
            })
          }
        />
      </div>
      <MentorFilters
        search={search}
        filter={listFilter(search)}
        onChange={(next) => navigate({ search: (s) => ({ ...s, ...next, page: undefined }), replace: true })}
      >
        <PillSelect
          label="排序"
          options={SORTS}
          value={search.sort ?? "added"}
          active={false}
          onChange={(sort) =>
            navigate({
              search: (s) => ({ ...s, sort: sort === "match" ? sort : undefined, page: undefined }),
              replace: true,
            })
          }
        />
      </MentorFilters>

      {search.status === "replied" && (
        <div className="flex px-7 pb-3 phone:px-4">
          <PillSelect
            label="回信结果"
            options={[[undefined, "不限"], ...OUTCOME_FILTERS]}
            value={search.outcome}
            active={search.outcome !== undefined}
            onChange={(outcome) => navigate({ search: (s) => ({ ...s, outcome, page: undefined }), replace: true })}
          />
        </div>
      )}
      {search.status === "contacted" && (
        <div className="flex flex-wrap items-center gap-2 px-7 pb-3 text-sm phone:px-4">
          <label className="flex items-center gap-2">
            <Checkbox
              checked={search.unansweredDays !== undefined}
              onCheckedChange={(checked) =>
                navigate({
                  search: (s) => ({ ...s, unansweredDays: checked ? days : undefined, page: undefined }),
                  replace: true,
                })
              }
            />
            发出超过
          </label>
          <NumberField
            aria-label="未回复的天数"
            min={1}
            max={36500}
            className="h-8 w-20"
            value={search.unansweredDays ?? days}
            onValueChange={(value) => {
              // The list keeps its days while the field gives none; the field shows them again once left.
              if (value === null) return;
              setDays(value);
              localStorage.setItem("unansweredDays", String(value));
              if (search.unansweredDays !== undefined)
                void navigate({ search: (s) => ({ ...s, unansweredDays: value, page: undefined }), replace: true });
            }}
          />
          天未回复
          {tracked && (
            <PillSelect
              label="打开情况"
              className="ml-4"
              options={[
                [undefined, "不限"],
                [true, "打开过"],
                [false, "未打开过"],
              ]}
              value={search.opened}
              active={search.opened !== undefined}
              onChange={(opened) => navigate({ search: (s) => ({ ...s, opened, page: undefined }), replace: true })}
            />
          )}
        </div>
      )}

      <MatchingProgress />
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scroller}
          className={`@container min-h-0 flex-1 overflow-y-auto px-4 phone:px-1.5 ${selected.size > 0 ? "pb-20" : ""}`}
        >
          {query.isError ? (
            <Notice title="导师列表未能加载" failure={failureOf(query.error)} />
          ) : !query.data ? (
            <Loading />
          ) : query.data.total === 0 ? (
            search.status || search.q || filtered(search) ? (
              <Notice icon={SearchX} title="无符合条件的导师" detail="可更换关键词或筛选条件再试" />
            ) : (
              <Notice
                icon={UsersRound}
                title="尚无导师"
                detail="添加导师后，可分析匹配度、给导师写信"
                actions={
                  <AddMentorMenu
                    trigger={<Button>添加导师</Button>}
                    align="center"
                    onImport={() => setImporting(true)}
                    onAdd={() => setAdding(true)}
                  />
                }
              />
            )
          ) : (
            <MentorTable
              mentors={query.data.mentors}
              selected={selected}
              selectable={!query.isPlaceholderData}
              onSelect={setSelected}
              // Rows of the previous filter, shown until this one's arrive, are not on its pages.
              list={query.isPlaceholderData ? undefined : search}
            />
          )}
        </div>
        <BatchBar
          count={selected.size}
          more={
            offerAll && (
              <Button
                variant="ghost"
                disabled={tickAll.isPending}
                onClick={() => tickAll.mutate({ filter: listFilter(search), from: selected })}
              >
                选择全部 {total.toLocaleString()} 位
              </Button>
            )
          }
          errors={[
            ...(tickAll.error ? [{ lead: "未能选择全部：", failure: failureOf(tickAll.error) }] : []),
            ...(addTag.error ? [{ lead: "未能添加标签：", failure: failureOf(addTag.error) }] : []),
            ...(trash.error ? [{ lead: "未能移入回收站：", failure: failureOf(trash.error) }] : []),
          ]}
          onClear={() => {
            setSelected(new Set());
            for (const action of [addTag, trash, tickAll]) if (!action.isPending) action.reset();
          }}
        >
          <Button
            variant="ghost"
            onClick={() => {
              const id = [...selected][0];
              if (selected.size === 1 && id !== undefined)
                void navigate({ to: "/mentors/$mentorId", params: { mentorId: id } });
              else setTask({ ids: [...selected], kind: "first" });
            }}
          >
            写信
          </Button>
          <Button variant="ghost" onClick={() => setTask({ ids: [...selected], kind: "follow_up" })}>
            追问
          </Button>
          {/* docs/ui.md#风格: the rest, used less, under "更多"; on a phone, these two as well. */}
          <div className="contents phone:hidden">
            <Button variant="ghost" onClick={() => setMatching([...selected])}>
              <AiIcon />
              分析匹配度
            </Button>
            <AddTagButton mentorIds={[...selected]} add={addTag} />
          </div>
          <Popover open={batchMore} onOpenChange={setBatchMore}>
            <PopoverTrigger render={<Button variant="ghost" size="icon" aria-label="更多" />}>
              <MoreHorizontal strokeWidth={1.6} />
            </PopoverTrigger>
            <PopoverContent side="top" align="end">
              <button
                className={`${MENU_ITEM} hidden phone:flex`}
                onClick={() => {
                  setBatchMore(false);
                  setMatching([...selected]);
                }}
              >
                分析匹配度
              </button>
              <AddTagButton
                mentorIds={[...selected]}
                add={addTag}
                trigger={<button className={`${MENU_ITEM} hidden phone:flex`}>添加标签</button>}
                onAdded={() => setBatchMore(false)}
              />
              <button
                className={MENU_ITEM}
                onClick={() => {
                  setBatchMore(false);
                  setEnriching([...selected]);
                }}
              >
                补全资料
              </button>
              {selected.size === 2 && first !== undefined && second !== undefined && (
                <button
                  className={MENU_ITEM}
                  onClick={() => {
                    setBatchMore(false);
                    setMerging([first, second]);
                  }}
                >
                  合并
                </button>
              )}
              {desktop && (
                <button
                  className={MENU_ITEM}
                  onClick={() => {
                    setBatchMore(false);
                    setExporting({
                      scope: { kind: "ids", value: [...selected] },
                      sort: search.sort,
                      count: selected.size,
                    });
                  }}
                >
                  导出
                </button>
              )}
              <Confirm
                trigger={
                  <button className={`${MENU_ITEM} hover:text-destructive`} disabled={trash.isPending}>
                    移入回收站
                  </button>
                }
                message={`把选中的 ${selected.size} 位导师移入回收站？未发出的邮件会取消，恢复导师后也不会恢复。`}
                action="移入回收站"
                onConfirm={() => {
                  setBatchMore(false);
                  trash.mutate([...selected]);
                }}
              />
            </PopoverContent>
          </Popover>
        </BatchBar>
        {task && <CreateTaskDialog {...task} onClose={() => setTask(null)} />}
        {matching && <MatchingDialog ids={matching} onClose={() => setMatching(null)} />}
        {enriching && <EnrichMentorsDialog ids={enriching} onClose={() => setEnriching(null)} />}
        {merging && <MergeDialog ids={merging} onClose={() => setMerging(null)} />}
      </div>

      <footer className="flex items-center justify-between gap-2 px-7 py-3 text-sm text-muted-foreground phone:px-4">
        <div className="flex items-center gap-1">
          <Link to="/mentors/trash" className={buttonVariants({ variant: "ghost", className: "-ml-3 px-3" })}>
            <Trash2 strokeWidth={1.6} />
            回收站
          </Link>
          {desktop && (
            <Button
              variant="ghost"
              className="px-2 phone:text-xs"
              disabled={!query.data}
              onClick={() =>
                setExporting({
                  scope: { kind: "filter", value: listFilter(search) },
                  sort: search.sort,
                  count: total,
                })
              }
            >
              <Download strokeWidth={1.6} />
              导出表格
            </Button>
          )}
        </div>
        <Pager
          page={page}
          total={total}
          onPage={(n) => navigate({ search: (s) => ({ ...s, page: n > 1 ? n : undefined }), replace: true })}
        />
      </footer>
    </div>
  );
}

/** The ways to add mentors, from the header and from an empty list. */
function AddMentorMenu({
  trigger,
  align,
  onImport,
  onAdd,
}: {
  trigger: ReactElement;
  align: "center" | "end";
  onImport: () => void;
  onAdd: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger render={trigger} />
      <PopoverContent align={align}>
        <Link to="/find" search={findSearch({ tab: "crawl" })} className={MENU_ITEM}>
          智能整理
        </Link>
        <Link to="/find" search={findSearch({ tab: "library" })} className={MENU_ITEM}>
          从导师库添加
        </Link>
        <button
          className={MENU_ITEM}
          onClick={() => {
            setOpen(false);
            onImport();
          }}
        >
          导入表格
        </button>
        <button
          className={MENU_ITEM}
          onClick={() => {
            setOpen(false);
            onAdd();
          }}
        >
          手动添加
        </button>
      </PopoverContent>
    </Popover>
  );
}
