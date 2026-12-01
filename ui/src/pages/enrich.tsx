import {
  type UseMutationResult,
  type UseQueryResult,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ErrorAlert } from "@/components/failure";
import { type ReactNode } from "react";
import { call } from "@/api/call";
import type { EnrichField, EnrichPlan, EnrichSkipReason, ModelRate } from "@/api/types";
import { ModelAction, AiIcon } from "@/components/ai-writing";
import { featureModel } from "@/components/model-dialog";
import { Button } from "@/components/ui/button";
import { costAt, hoursNote, money, UNITS } from "@/format";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { PAGE, PAGE_TOKENS, refreshCrawls } from "@/pages/crawls";
import { findSearch } from "@/pages/find-search";

export const ENRICH_FIELDS: Record<EnrichField, string> = {
  email: "邮箱",
  alias: "别名",
  homepage: "主页",
  paper: "代表论文",
  research: "研究方向",
  affiliation: "单位",
  university: "学校",
  school: "学院",
  department: "系所",
  title: "职称",
};

const ENRICH_SKIP: Record<EnrichSkipReason, string> = {
  missing_profile: "无个人页",
  deleted_crawl: "原整理记录已删除",
  complete: "资料已全",
  active: "正在补全",
  reviewed: "已处理或已删除",
  trashed: "在回收站里",
  pending: "候选里有待审核的",
  shared: "和另一位是同一个页面",
};

export function SkippedEnrich({ plan }: { plan: EnrichPlan }) {
  const count = plan.skipped.reduce((sum, group) => sum + group.ids.length, 0);
  return count > 0 ? (
    <>
      {" "}
      · 跳过 {count} 位（{plan.skipped.map((group) => `${ENRICH_SKIP[group.reason]} ${group.ids.length} 位`).join("、")}
      ）
    </>
  ) : null;
}

export function EnrichCandidatesDialog({
  ids,
  onClose,
  onDone,
}: {
  ids: number[];
  onClose: () => void;
  onDone: (result: EnrichPlan) => void;
}) {
  const preview = useQuery({ queryKey: ["previewEnrich", ids], queryFn: () => call("previewEnrich", { ids }) });
  const start = useMutation({ mutationFn: () => call("enrichCandidates", { ids }), onSuccess: onDone });
  return (
    <EnrichDialog
      title="补全候选信息"
      preview={preview}
      start={start}
      note="只补空着的资料，保留已有值。网页内容和候选姓名、别名、已有单位将发给模型服务商。可在后台暂停或取消；所属整理已暂停时，补全也会等待继续。"
      onClose={onClose}
    />
  );
}

/** docs/design.md#导师: what is found for mentors already in the list waits as candidates for review. */
export function EnrichMentorsDialog({ ids, onClose }: { ids: number[]; onClose: () => void }) {
  const client = useQueryClient();
  const preview = useQuery({
    queryKey: ["previewEnrichMentors", ids],
    queryFn: () => call("previewEnrichMentors", { ids }),
  });
  const start = useMutation({
    mutationFn: () => call("enrichMentors", { ids }),
    onSuccess: () => refreshCrawls(client),
  });
  const started = start.data;
  return (
    <EnrichDialog
      title="补全导师资料"
      preview={preview}
      start={start}
      note="只补空着的资料，补到的先放进候选，审核后才并进导师。网页内容和导师姓名、别名、已有单位将发给模型服务商，个人备注和标签不会发送。可在后台暂停或取消。"
      onClose={onClose}
    >
      {started && (
        <p role="status">
          {started.crawlId === null ? "无需要补全的导师" : `已开始补全 ${started.ids.length} 位`}
          <SkippedEnrich plan={started} />
          {started.crawlId !== null && (
            <Link
              to="/find"
              search={findSearch({ crawl: started.crawlId })}
              className="ml-2 text-brand-text"
              onClick={onClose}
            >
              去审核
            </Link>
          )}
        </p>
      )}
    </EnrichDialog>
  );
}

/** "约 0.12～0.48 元": each mentor reads one to four pages. */
function costRange(rate: ModelRate, mentors: number) {
  const least = costAt(rate, PAGE.input * mentors, PAGE.output * mentors);
  const most = least * 4;
  const unit = UNITS[rate.currency];
  // As in money(), what costs less than 0.01 never reads 0.00: then only the most it may come to.
  let range = `约 ${least.toFixed(2)}～${most.toFixed(2)} ${unit}`;
  if (least > 0 && least < 0.01) range = most < 0.01 ? money(most, rate.currency) : `最多约 ${most.toFixed(2)} ${unit}`;
  return range + hoursNote(rate);
}

/** Once started, `children` tells how it went in place of the plan, which then no longer holds. */
function EnrichDialog({
  title,
  preview,
  start,
  note,
  onClose,
  children,
}: {
  title: string;
  preview: UseQueryResult<EnrichPlan>;
  start: UseMutationResult<EnrichPlan, Error, void>;
  note: string;
  onClose: () => void;
  children?: ReactNode;
}) {
  const client = useQueryClient();
  const models = useQuery({ queryKey: ["listModelConfigs"], queryFn: () => call("listModelConfigs", {}) });
  const chosen = models.data && featureModel(models.data, "crawl");
  const count = preview.data?.ids.length ?? 0;
  const rate = chosen?.rate;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !start.isPending) onClose();
      }}
    >
      <DialogContent className="w-[520px]">
        <DialogHeader>{title}</DialogHeader>
        <DialogBody className="space-y-4 text-sm">
          {children ?? (
            <>
              {preview.data && (
                <p>
                  补全 {count} 位<SkippedEnrich plan={preview.data} />
                </p>
              )}
              <p>模型：{chosen ? `${chosen.name || chosen.model}（${chosen.model}）` : "尚未添加模型"}</p>
              <p className="text-muted-foreground">
                每位预计读取 1～4 页，约 {PAGE_TOKENS}～{PAGE_TOKENS * 4} Token；本次约{" "}
                {(count * PAGE_TOKENS).toLocaleString()}～{(count * PAGE_TOKENS * 4).toLocaleString()} Token
                {rate && `，${costRange(rate, count)}`}
                。仅为估算，以实际页面和服务商报告为准。
              </p>
            </>
          )}
          <p className="text-muted-foreground">{note}</p>
          <ErrorAlert error={preview.error ?? models.error ?? start.error} />
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={start.isPending} onClick={onClose}>
            关闭
          </Button>
          <ModelAction
            feature="crawl"
            disabled={!preview.data || count === 0 || start.isPending || start.isSuccess}
            onWrite={() =>
              start.mutate(undefined, { onError: () => client.invalidateQueries({ queryKey: ["listModelConfigs"] }) })
            }
          >
            <AiIcon />
            {start.isPending ? "正在安排…" : "开始补全"}
          </ModelAction>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
