import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { ChevronLeft, SearchX, UsersRound } from "lucide-react";
import { Fragment, type ReactNode, useMemo, useState } from "react";
import { call, failureOf } from "@/api/call";
import { callQuery } from "@/api/query";
import { useLayerStep } from "@/back";
import { FailureNote } from "@/components/failure";
import type { LibraryAddPreview, LibraryAdded, LibraryMentor, LibraryOrg } from "@/api/types";
import { AccountDialog, type AccountMode, AgreeTermsButton, useAccount } from "@/components/account";
import { addedMessage, LibraryAddDialog, needsChoices, refreshLibrary } from "@/components/library";
import { Missing, placeOf } from "@/components/mentor";
import { Pager, useLastPage } from "@/components/mentor-table";
import { Notice } from "@/components/notice";
import { SearchBox } from "@/components/search-box";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, ExpandChevron } from "@/components/ui/collapsible";
import { Checkbox } from "@/components/ui/checkbox";
import { Tooltip } from "@/components/ui/tooltip";
import { Input } from "@/components/ui/input";
import { day } from "@/format";
import { useKeptScroll } from "@/kept-scroll";
import { Loading } from "@/components/loading";

const LIMIT = 200;
const collator = new Intl.Collator("zh-CN");

/** 找导师 › 导师库 (docs/ui.md#找导师): only for a logged-in account, as the server counts what it hands out. */
export function LibraryTab() {
  const account = useAccount();
  const [dialog, setDialog] = useState<AccountMode | null>(null);
  const state = account.data;
  if (account.error) return <Notice title="账号未能读取" failure={failureOf(account.error)} />;
  if (!state) return <Loading />;
  if (state.kind === "loggedIn" && state.termsOutdated) {
    return (
      <Notice title="尚未同意新版条款" detail="同意新版《用户服务协议》和《隐私政策》后，方可使用导师库">
        <div className="mt-4">
          <AgreeTermsButton />
        </div>
      </Notice>
    );
  }
  if (state.kind === "loggedIn") return <Library />;
  return (
    <Notice
      title="登录后使用导师库"
      detail="导师库是维护者整理的各校导师资料，登录后可以浏览，选好的导师直接添加到导师列表"
    >
      {state.kind === "expired" && <p className="mt-2 text-sm text-warning">登录已失效，请重新登录</p>}
      <div className="mt-4 flex justify-center gap-2">
        <Button onClick={() => setDialog("login")}>登录</Button>
        <Button variant="quiet" onClick={() => setDialog("register")}>
          注册
        </Button>
      </div>
      {dialog && (
        <AccountDialog
          mode={dialog}
          email={state.kind === "expired" ? state.email : undefined}
          onClose={() => setDialog(null)}
        />
      )}
    </Notice>
  );
}

function Library() {
  const s = useSearch({ from: "/find" });
  const navigate = useNavigate({ from: "/find" });
  const client = useQueryClient();
  const orgs = useQuery({ ...callQuery("getLibraryOrgs"), meta: { kept: true } });
  const list = useQuery({
    queryKey: ["listLibraryMentors", s.org, s.q, s.libraryPage],
    queryFn: () => call("listLibraryMentors", { org: s.org, q: s.q, page: s.libraryPage }),
    placeholderData: keepPreviousData,
    meta: { kept: true },
  });
  const scroller = useKeptScroll<HTMLDivElement>(list, `${s.org} ${s.q} ${s.libraryPage}`);
  const quota = useQuery({ ...callQuery("getLibraryQuota"), meta: { kept: true } });
  // Ticked records, and whether each was taken before and so does not count toward today's number.
  const [selected, setSelected] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [expanded, setExpanded] = useState<string | null>(null);
  // On a phone the schools take the whole screen while choosing, a step that going back closes.
  const [picking, setPicking] = useState(false);
  useLayerStep(picking, () => setPicking(false));
  const [choosing, setChoosing] = useState<{ ids: string[]; preview: LibraryAddPreview } | null>(null);
  const [added, setAdded] = useState<LibraryAdded | null>(null);
  const done = (result: LibraryAdded) => {
    setAdded(result);
    setChoosing(null);
    setSelected(new Map());
  };
  const add = useMutation({
    mutationFn: async (ids: string[]) => {
      const preview = await call("previewLibraryAdd", { ids });
      // Reading the records for the preview already used up today's number for them.
      setSelected(new Map(ids.map((id) => [id, true])));
      return needsChoices(preview) ? { ids, preview } : { added: await call("addLibraryMentors", { ids }) };
    },
    onSuccess: (r) => (r.added ? done(r.added) : setChoosing(r)),
    onSettled: () => refreshLibrary(client),
  });
  useLastPage(list.isSuccess && !list.isFetching ? list.data.total : undefined, s.libraryPage, (page) =>
    navigate({ search: (old) => ({ ...old, libraryPage: page }), replace: true }),
  );
  const byId = useMemo(() => new Map(orgs.data?.orgs.map((o) => [o.id, o])), [orgs.data]);
  const path = s.org ? pathOf(s.org, byId) : [];
  const items = list.data?.mentors ?? [];
  const counted = [...selected.values()].filter((fetched) => !fetched).length;
  const remaining = quota.data?.remaining;
  // Rows of the previous page stay on screen until the next arrives, and must not be ticked meanwhile.
  const waiting = list.isPlaceholderData;
  const selectable = items.filter((m) => m.local?.kind !== "added" && m.local?.kind !== "trashed");
  const tick = (ms: LibraryMentor[], on: boolean) =>
    setSelected((old) => {
      const next = new Map(old);
      for (const m of ms) {
        if (!on) next.delete(m.id);
        else if (next.size < LIMIT) next.set(m.id, m.fetched);
      }
      return next;
    });
  const choose = (org: string | undefined) => {
    setPicking(false);
    setExpanded(null);
    void navigate({ search: (old) => ({ ...old, org, libraryPage: 1 }), replace: true });
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1">
        <aside
          aria-label="选择学校"
          className={`flex w-64 shrink-0 flex-col gap-2 overflow-y-auto pr-2 pb-6 pl-7 compact:w-full compact:px-7 phone:px-4 [&>*]:shrink-0 ${picking ? "" : "compact:hidden"}`}
        >
          {orgs.error ? (
            <Retry error={orgs.error} onRetry={() => void orgs.refetch()} />
          ) : (
            orgs.data && <Orgs orgs={orgs.data.orgs} byId={byId} selected={s.org} onSelect={choose} />
          )}
        </aside>
        <section className={`flex min-w-0 flex-1 flex-col ${picking ? "compact:hidden" : ""}`}>
          <div className="flex shrink-0 flex-wrap items-center gap-3 px-7 pb-3 phone:px-4">
            <Button variant="ghost" className="hidden px-2 compact:inline-flex" onClick={() => setPicking(true)}>
              <ChevronLeft strokeWidth={1.6} />
              {path.at(-1)?.name ?? "全部学校"}
            </Button>
            <SearchBox
              label="搜索导师库"
              placeholder="搜索姓名或研究方向"
              className="w-[320px] phone:w-full"
              value={s.q ?? ""}
              onChange={(q) => {
                setExpanded(null);
                void navigate({ search: (old) => ({ ...old, q: q || undefined, libraryPage: 1 }), replace: true });
              }}
            />
            {list.data && (
              <span className="text-sm text-muted-foreground">共 {list.data.total.toLocaleString()} 位</span>
            )}
          </div>
          <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-7 pb-6 phone:px-4">
            {added && (
              <p
                role="status"
                className="mb-3 flex flex-wrap items-center gap-x-3 rounded-md bg-muted px-3 py-2 text-sm"
              >
                {addedMessage(added)}
                <Link to="/mentors" className="link">
                  去导师列表
                </Link>
              </p>
            )}
            {list.error && <Retry error={list.error} onRetry={() => void list.refetch()} />}
            {list.isPending && <Loading />}
            {list.data?.total === 0 && (
              <div className="py-6">
                {s.q ? (
                  <Notice icon={SearchX} title={`未找到“${s.q}”`} detail="可更换关键词再试" />
                ) : (
                  <Notice icon={UsersRound} title="这里尚无导师" detail="可选择其他学校或学院查看" />
                )}
              </div>
            )}
            {items.length > 0 && (
              <div className="@container -mx-3">
                <div className={`${COLUMNS} px-3 pb-1 text-sm text-muted-foreground @max-[560px]:flex`}>
                  <label className="flex items-center gap-3">
                    <Checkbox
                      aria-label="选择本页"
                      disabled={waiting || selectable.length === 0}
                      checked={selectable.length > 0 && selectable.every((m) => selected.has(m.id))}
                      indeterminate={
                        selectable.some((m) => selected.has(m.id)) && !selectable.every((m) => selected.has(m.id))
                      }
                      onCheckedChange={(checked) => tick(selectable, checked)}
                    />
                    <span className="hidden @max-[560px]:inline">选择本页</span>
                  </label>
                  {["导师", "学校和学院", "研究方向"].map((h) => (
                    <span key={h} className="@max-[560px]:hidden">
                      {h}
                    </span>
                  ))}
                </div>
                <ul className="flex flex-col gap-[3px]">
                  {items.map((m) => (
                    <Row
                      key={m.id}
                      mentor={m}
                      university={path[0]?.name}
                      selected={selected.has(m.id)}
                      disabled={waiting || (selected.size >= LIMIT && !selected.has(m.id))}
                      expanded={expanded === m.id}
                      onTick={(on) => tick([m], on)}
                      onExpand={() => setExpanded(expanded === m.id ? null : m.id)}
                    />
                  ))}
                </ul>
              </div>
            )}
            {list.data && (
              <div className="mt-3 flex justify-end empty:hidden">
                <Pager
                  page={s.libraryPage}
                  total={list.data.total}
                  onPage={(page) => {
                    setExpanded(null);
                    void navigate({ search: (old) => ({ ...old, libraryPage: page }), replace: true });
                  }}
                />
              </div>
            )}
            <p className="mt-6 text-xs text-muted-foreground">
              服务器会记下你添加过哪些导师，用来计算每天的数量和推送资料更新；你的标签、备注、往来和匹配结果不会上传
            </p>
          </div>
        </section>
      </div>
      <footer className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-7 py-3 text-sm phone:px-4">
        <span>已选 {selected.size} 位</span>
        {selected.size > 0 && (
          <Button variant="ghost" size="sm" onClick={() => setSelected(new Map())}>
            清空
          </Button>
        )}
        {selected.size >= LIMIT && <span className="text-muted-foreground">一次最多选 {LIMIT} 位</span>}
        <Quota remaining={remaining} counted={counted} />
        <span className="grow" />
        {(quota.error ?? add.error) && (
          <FailureNote role="alert" className="text-destructive" failure={failureOf(quota.error ?? add.error)} />
        )}
        <Button
          disabled={selected.size === 0 || add.isPending || (remaining !== undefined && counted > remaining)}
          onClick={() => add.mutate([...selected.keys()])}
        >
          {add.isPending ? "正在添加…" : "添加到导师列表"}
        </Button>
      </footer>
      {choosing && (
        <LibraryAddDialog
          ids={choosing.ids}
          initial={choosing.preview}
          onClose={() => setChoosing(null)}
          onDone={(result) => {
            done(result);
            refreshLibrary(client);
          }}
        />
      )}
    </div>
  );
}

function Quota({ remaining, counted }: { remaining: number | undefined; counted: number }) {
  if (remaining === undefined) return null;
  return (
    <span className={counted > remaining ? "text-warning" : "text-muted-foreground"}>
      {remaining === 0
        ? "今天的数量已用完，明天 0 点（北京时间）恢复"
        : counted > remaining
          ? `今天还可添加 ${remaining} 位，已选的有 ${counted} 位要计入数量`
          : `今天还可添加 ${remaining} 位`}
    </span>
  );
}

/** The org and its parents, the school first. */
function pathOf(id: string, byId: ReadonlyMap<string, LibraryOrg>): LibraryOrg[] {
  const path: LibraryOrg[] = [];
  for (let org = byId.get(id); org; org = org.parentId ? byId.get(org.parentId) : undefined) path.unshift(org);
  return path;
}

const DEPTH = ["pl-3.5", "pl-7.5", "pl-11.5"];

function orgRow(current: boolean) {
  return `relative flex items-center rounded-md pr-1 text-sm outline-ring has-focus-visible:outline-2 ${current ? "bg-selected" : "hover:bg-muted"}`;
}

function Orgs({
  orgs,
  byId,
  selected,
  onSelect,
}: {
  orgs: LibraryOrg[];
  byId: ReadonlyMap<string, LibraryOrg>;
  selected: string | undefined;
  onSelect: (org: string | undefined) => void;
}) {
  const [filter, setFilter] = useState("");
  const children = useMemo(() => {
    const byParent = new Map<string | null, LibraryOrg[]>();
    for (const o of orgs.toSorted((a, b) => collator.compare(a.name, b.name)))
      byParent.set(o.parentId, [...(byParent.get(o.parentId) ?? []), o]);
    return byParent;
  }, [orgs]);
  // Each school opens and closes on its own; the chosen one and its parents open to show where it is.
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [shown, setShown] = useState<string>();
  if (selected !== shown) {
    setShown(selected);
    if (selected) setOpen((old) => new Set([...old, ...pathOf(selected, byId).map((o) => o.id)]));
  }
  const toggle = (id: string) =>
    setOpen((old) => {
      const next = new Set(old);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const keyword = filter.trim().toLowerCase();
  const row = (o: LibraryOrg, depth: number, label = o.name) => {
    const branch = !keyword && children.has(o.id);
    return (
      <div key={o.id} className={`${orgRow(o.id === selected)} ${DEPTH[depth]}`}>
        <button
          aria-current={o.id === selected || undefined}
          // Choosing the school already chosen opens or closes it, as its chevron does.
          onClick={() => (o.id === selected && branch ? toggle(o.id) : onSelect(o.id))}
          className="flex min-w-0 grow items-baseline gap-2 py-1.5 pr-1 text-left outline-none after:absolute after:inset-0"
        >
          <span className="min-w-0 grow break-words">{label}</span>
          <span className="shrink-0 text-xs text-muted-foreground">{o.count}</span>
        </button>
        {!keyword &&
          (branch ? (
            <button
              aria-label={`${open.has(o.id) ? "收起" : "展开"}${o.name}`}
              aria-expanded={open.has(o.id)}
              onClick={() => toggle(o.id)}
              className="relative z-10 grid size-7 shrink-0 place-items-center rounded-md outline-none hover:bg-press focus-visible:outline-2 focus-visible:outline-ring"
            >
              <ExpandChevron />
            </button>
          ) : (
            <span className="size-7 shrink-0" />
          ))}
      </div>
    );
  };
  const tree = (parent: string | null, depth: number): ReactNode =>
    children.get(parent)?.map((o) => (
      <Fragment key={o.id}>
        {row(o, depth)}
        {open.has(o.id) && tree(o.id, depth + 1)}
      </Fragment>
    ));
  return (
    <>
      <Input
        aria-label="搜索学校或学院"
        placeholder="搜索学校或学院"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <nav aria-label="学校和学院" className="flex flex-col gap-[3px]">
        {keyword ? (
          orgs
            .filter((o) => o.name.toLowerCase().includes(keyword))
            .toSorted((a, b) => collator.compare(a.name, b.name))
            .map((o) =>
              row(
                o,
                0,
                pathOf(o.id, byId)
                  .map((p) => p.name)
                  .join(" · "),
              ),
            )
        ) : (
          <>
            <div className={`${orgRow(selected === undefined)} ${DEPTH[0]}`}>
              <button
                aria-current={selected === undefined || undefined}
                onClick={() => onSelect(undefined)}
                className="grow py-1.5 text-left outline-none after:absolute after:inset-0"
              >
                全部学校
              </button>
            </div>
            {tree(null, 0)}
          </>
        )}
      </nav>
    </>
  );
}

// docs/ui.md#布局: the columns of the mentor table, on rows that turn into cards where they do not fit.
const COLUMNS =
  "grid grid-cols-[16px_minmax(140px,1fr)_minmax(160px,1.2fr)_minmax(180px,1.6fr)] items-center gap-3 @max-[560px]:grid-cols-[16px_minmax(0,1fr)] @max-[560px]:gap-y-0.5";

function Row({
  mentor: m,
  university,
  selected,
  disabled,
  expanded,
  onTick,
  onExpand,
}: {
  mentor: LibraryMentor;
  /** The school chosen on the left, which goes without saying on each row. */
  university: string | undefined;
  selected: boolean;
  disabled: boolean;
  expanded: boolean;
  onTick: (on: boolean) => void;
  onExpand: () => void;
}) {
  const local = m.local;
  const blocked = local?.kind === "added" || local?.kind === "trashed";
  return (
    <li
      className={`animate-fade-in rounded-md outline-ring has-focus-visible:outline-2 ${selected ? "bg-selected" : expanded ? "bg-muted" : "hover:bg-muted"}`}
    >
      {/* The name's button stretches over the row, so the whole row opens the preview. */}
      <div className={`${COLUMNS} relative min-h-[62px] px-3 py-2.5`}>
        <div className="relative z-10 flex @max-[560px]:row-span-3 @max-[560px]:self-start @max-[560px]:pt-0.5">
          <Checkbox
            aria-label={`选择${m.name}`}
            checked={selected}
            disabled={blocked || disabled}
            onCheckedChange={onTick}
            className="relative after:absolute after:-inset-3"
          />
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <button
            className="flex min-w-0 items-center gap-1.5 text-left outline-none after:absolute after:inset-0"
            aria-expanded={expanded}
            onClick={onExpand}
          >
            <span className="truncate font-medium">{m.name}</span>
            {m.title && <span className="shrink-0 text-sm text-muted-foreground">{m.title}</span>}
            <ExpandChevron />
          </button>
          {local?.kind === "added" && <span className="text-xs text-muted-foreground">已添加</span>}
          {local?.kind === "trashed" && <span className="text-xs text-muted-foreground">在回收站</span>}
          {local?.kind === "maybeExisting" && (
            <Tooltip content={`导师列表里有同名、同校的${local.name}`}>
              <span className="relative z-10 text-xs text-warning">可能已有</span>
            </Tooltip>
          )}
          {m.emailCount === 0 && <span className="text-xs text-warning">无邮箱</span>}
        </div>
        <div className="min-w-0 text-sm @max-[560px]:col-start-2 @max-[560px]:flex @max-[560px]:gap-1.5">
          {m.university !== university && <div className="truncate @max-[560px]:shrink-0">{m.university}</div>}
          <div className="truncate text-muted-foreground">{[m.school, m.department].filter(Boolean).join(" ")}</div>
        </div>
        <div className="truncate text-sm text-muted-foreground @max-[560px]:col-start-2">{m.research}</div>
      </div>
      <Collapsible open={expanded}>
        <CollapsibleContent>
          <Preview id={m.id} />
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function Preview({ id }: { id: string }) {
  const preview = useQuery({
    queryKey: ["previewLibraryMentor", id],
    queryFn: () => call("previewLibraryMentor", { id }),
    meta: { kept: true },
  });
  if (preview.error)
    return (
      <div className="pr-3 pb-2 pl-10">
        <Retry error={preview.error} onRetry={() => void preview.refetch()} />
      </div>
    );
  const p = preview.data;
  if (!p) return null;
  return (
    <dl className="grid grid-cols-[64px_minmax(0,1fr)] gap-x-3 gap-y-2 pt-1 pr-3 pb-4 pl-10 text-sm [&_dd]:wrap-anywhere [&_dt]:text-muted-foreground">
      {p.aliases.length > 0 && (
        <>
          <dt>别名</dt>
          <dd>{p.aliases.join("、")}</dd>
        </>
      )}
      <dt>单位</dt>
      <dd>
        {p.units.length === 0 && <Missing>未填写</Missing>}
        {p.units.map((u, n) => (
          <div key={n}>{[placeOf(u), u.title].filter(Boolean).join("，")}</div>
        ))}
      </dd>
      <dt>邮箱</dt>
      <dd>{p.emailCount > 0 ? `有 ${p.emailCount} 个邮箱，添加后可见` : <Missing>无邮箱</Missing>}</dd>
      <dt>研究方向</dt>
      <dd className="whitespace-pre-wrap">{p.research ?? <Missing>未填写</Missing>}</dd>
      {p.papers.length > 0 && (
        <>
          <dt>代表论文</dt>
          <dd>
            <ol className="flex list-decimal flex-col gap-1 pl-[1.1em]">
              {p.papers.map((paper) => (
                <li key={paper}>{paper}</li>
              ))}
            </ol>
          </dd>
        </>
      )}
      {p.verifiedAt !== null && (
        <>
          <dt>核实</dt>
          <dd>{day(p.verifiedAt)}</dd>
        </>
      )}
    </dl>
  );
}

function Retry({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <FailureNote role="alert" className="py-2 text-sm text-destructive" failure={failureOf(error)}>
      <Button variant="ghost" size="sm" className="ml-2" onClick={onRetry}>
        重试
      </Button>
    </FailureNote>
  );
}
