import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, useChildMatches, useNavigate } from "@tanstack/react-router";
import { getVersion } from "@tauri-apps/api/app";
import { ChevronRight, TriangleAlert } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import {
  autostartEnabled,
  checkUpdate,
  dataLocation,
  exportLogs,
  notificationPermission,
  openDataLocation,
  openNotificationSettings,
  requestNotificationPermission,
  setAutostart,
} from "@/api/app";
import { call, failureOf } from "@/api/call";
import type { TelemetryStatus } from "@/api/types";
import { ChangelogDialog } from "@/components/changelog";
import { FailureNote } from "@/components/failure";
import { FeedbackDialog } from "@/components/feedback";
import { ModelAction } from "@/components/ai-writing";
import { refreshReplyOutcomes } from "@/components/mentor";
import { UpdateDialog, useUpdate } from "@/components/update";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogHeader } from "@/components/ui/dialog";
import { Help } from "@/components/ui/help";
import { Segments } from "@/components/ui/segments";
import { desktop } from "@/host";
import { BackButton } from "@/back";
import { COMPACT, useCompact } from "@/layout";
import { LegalLink } from "@/legal";
import { QQ_GROUP, joinQqGroup } from "@/components/qq-group";
import { savedTheme, setTheme } from "@/theme";
import { time } from "@/format";

// docs/ui.md#页面: sections in groups; only the ones that exist so far.
const GROUPS = [
  {
    label: "个人",
    sections: [
      { to: "/settings/profile", label: "个人资料" },
      { to: "/settings/materials", label: "材料" },
      { to: "/settings/templates", label: "模板" },
      { to: "/settings/letter-style", label: "信件样式" },
    ],
  },
  {
    label: "邮件",
    sections: [
      { to: "/settings/mailboxes", label: "邮箱" },
      { to: "/settings/checks", label: "发送前检查" },
      { to: "/settings/replies", label: "回信处理" },
      { to: "/settings/tracking", label: "邮件追踪" },
    ],
  },
  { label: "AI", sections: [{ to: "/settings/models", label: "模型" }] },
  {
    label: "应用",
    sections: [
      { to: "/settings/appearance", label: "外观" },
      { to: "/settings/notifications", label: "通知" },
      { to: "/settings/background", label: "后台运行", desktopOnly: true },
      { to: "/settings/backup", label: "备份" },
      { to: "/settings/remote", label: "手机和 Agent", desktopOnly: true },
      { to: "/settings/account", label: "账号和 Plus" },
      { to: "/settings/about", label: "关于和日志" },
    ],
  },
] as const;

/** The group list beside the open section; in a narrow window, the list first and then one section. */
export function SettingsPage() {
  // A section is open unless this is the bare /settings, which in a narrow window is the group list.
  const open = useChildMatches({ select: (matches) => matches.some((m) => m.routeId !== "/settings/") });
  const section = useChildMatches({ select: (matches) => matches[0]?.routeId });
  // docs/ui.md#页面: a wider window opens the first section, including when a narrow one widens.
  const navigate = useNavigate();
  const narrow = useCompact();
  useEffect(() => {
    const compact = matchMedia(COMPACT);
    const openFirst = () => {
      if (!open && !compact.matches) void navigate({ to: GROUPS[0].sections[0].to, replace: true });
    };
    openFirst();
    compact.addEventListener("change", openFirst);
    return () => compact.removeEventListener("change", openFirst);
  }, [open, navigate]);
  return (
    <div className="grid min-h-0 flex-1 grid-cols-[220px_minmax(0,1fr)] compact:grid-cols-1">
      {/* Taller than the window, the list scrolls rather than squeeze its rows. */}
      <nav className={`flex flex-col gap-5 overflow-y-auto px-3 py-6 [&>*]:shrink-0 ${open ? "compact:hidden" : ""}`}>
        <div className="hidden items-center gap-1 px-3 compact:flex">
          <BackButton
            up={() => void navigate({ to: "/more", replace: true })}
            className="-ml-2 hidden phone:inline-flex"
          />
          <h1 className="text-[22px] font-semibold">设置</h1>
        </div>
        {/* docs/ui.md#页面: the first-run guide, at hand after it is done or skipped. */}
        <Link to="/welcome" className="flex h-10 items-center justify-between rounded-md px-3 hover:bg-muted">
          开始使用
          <ChevronRight className="hidden size-[18px] text-muted-foreground compact:block" strokeWidth={1.6} />
        </Link>
        {GROUPS.map((g) => (
          <div key={g.label} className="flex flex-col gap-1">
            <h2 className="px-3 pb-1 text-sm text-muted-foreground">{g.label}</h2>
            {g.sections
              .filter((s) => desktop || !("desktopOnly" in s))
              .map((s) => (
                <Link
                  key={s.to}
                  to={s.to}
                  // docs/ui.md#交互: one opened beside the list is no step to go back over.
                  replace={!narrow}
                  className="flex h-10 items-center justify-between rounded-md px-3"
                  activeProps={{ className: "bg-selected font-medium text-brand-text" }}
                  inactiveProps={{ className: "hover:bg-muted" }}
                >
                  {s.label}
                  <ChevronRight className="hidden size-[18px] text-muted-foreground compact:block" strokeWidth={1.6} />
                </Link>
              ))}
          </div>
        ))}
      </nav>
      <div
        className={`min-h-0 overflow-y-auto border-l border-border compact:border-0 ${open ? "" : "compact:hidden"}`}
      >
        {/* docs/ui.md#动效: another section fades in. */}
        <div key={section} className="animate-enter">
          <Outlet />
        </div>
      </div>
    </div>
  );
}

/** A settings section: its title, with the way back to the list in a narrow window. */
export function Section({ title, children }: { title: string; children: ReactNode }) {
  const navigate = useNavigate();
  return (
    <section className="mx-auto flex w-full max-w-[640px] flex-col gap-6 px-8 py-6 phone:px-4 phone:py-3">
      <header className="flex items-center gap-1">
        <BackButton
          up={() => void navigate({ to: "/settings", replace: true })}
          className="-ml-2 hidden compact:inline-flex"
        />
        <h1 className="text-2xl font-semibold phone:text-[22px]">{title}</h1>
      </header>
      {children}
    </section>
  );
}

/** A part of a section under its name, with details behind a "?" (docs/ui.md#控件 说明). */
/** A "?" explanation: its name for the usage statistics, and what it says. */
export type Explanation = { name: string; body: ReactNode };

export function Row({ label, help, children }: { label: string; help?: Explanation; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <h2 className="flex items-center gap-1 font-medium">
        {label}
        {help && (
          <Help name={help.name} label={label}>
            {help.body}
          </Help>
        )}
      </h2>
      {children}
    </div>
  );
}

/**
 * A setting turned on and off by its switch alone (docs/ui.md#控件): its name, with details behind a
 * "?", and a line on what it does; failures and what the setting shows go underneath.
 */
export function SwitchRow({
  label,
  help,
  summary,
  control,
  children,
}: {
  label: string;
  help?: Explanation;
  summary?: ReactNode;
  control: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-1">
          {label}
          {help && (
            <Help name={help.name} label={label}>
              {help.body}
            </Help>
          )}
        </div>
        {control}
      </div>
      {summary && <p className="text-sm text-muted-foreground">{summary}</p>}
      {children}
    </div>
  );
}

export function AppearanceSection() {
  const [theme, setShown] = useState(savedTheme);
  return (
    <Section title="外观">
      <Row label="颜色">
        <Segments
          label="颜色"
          className="self-start"
          value={theme}
          options={[
            ["system", "跟随系统"],
            ["light", "浅色"],
            ["dark", "深色"],
          ]}
          onChange={(t) => {
            setTheme(t);
            setShown(t);
          }}
        />
      </Row>
    </Section>
  );
}

export function AboutSection() {
  const version = useQuery({ queryKey: ["appVersion"], queryFn: getVersion, staleTime: Infinity });
  return (
    <Section title="关于和日志">
      <Row label="版本">
        <p className="text-sm text-muted-foreground select-text">{version.data ?? " "}</p>
        {desktop && <CheckUpdate />}
      </Row>
      {desktop && <ComputerSide />}
      <QqGroupRow />
      <Row label="条款">
        <p className="flex flex-wrap text-sm">
          <LegalLink legal="terms" />
          <LegalLink legal="privacy" />
          <LegalLink legal="plus" />
        </p>
      </Row>
    </Section>
  );
}

function QqGroupRow() {
  const copy = useMutation({ mutationFn: () => navigator.clipboard.writeText(QQ_GROUP) });
  return (
    <Row label="交流群">
      <p className="text-sm text-muted-foreground select-text">QQ 群 {QQ_GROUP}，和其他同学交流使用中的问题</p>
      <div className="flex items-center gap-3">
        <Button variant="quiet" onClick={joinQqGroup}>
          加入
        </Button>
        <Button variant="quiet" onClick={() => copy.mutate()}>
          {copy.isSuccess ? "已复制" : "复制群号"}
        </Button>
        {copy.isError && <FailureNote className="text-sm text-destructive" failure={failureOf(copy.error)} />}
      </div>
    </Row>
  );
}

/** Where the data and logs are, which only the computer can open or save. */
function ComputerSide() {
  const location = useQuery({ queryKey: ["dataLocation"], queryFn: dataLocation, staleTime: Infinity });
  const open = useMutation({ mutationFn: openDataLocation });
  const exported = useMutation({ mutationFn: exportLogs });
  const [feedback, setFeedback] = useState(false);
  return (
    <>
      {feedback && <FeedbackDialog onClose={() => setFeedback(false)} />}
      <Row label="数据位置">
        <p className="text-sm break-all text-muted-foreground select-text">{location.data ?? " "}</p>
        <div className="flex items-center gap-3">
          <Button variant="quiet" disabled={open.isPending} onClick={() => open.mutate()}>
            打开
          </Button>
          {open.isError && <FailureNote className="text-sm text-destructive" failure={failureOf(open.error)} />}
        </div>
      </Row>
      <TelemetryRow />
      <Row label="日志">
        <p className="text-sm text-muted-foreground">日志记下应用做过的事，用来查明问题，不含邮件正文、密码和密钥</p>
        <div className="flex items-center gap-3">
          <Button variant="quiet" disabled={exported.isPending} onClick={() => exported.mutate()}>
            导出日志
          </Button>
          <Button variant="quiet" onClick={() => setFeedback(true)}>
            反馈问题
          </Button>
          {exported.data && <span className="text-sm text-muted-foreground">已导出</span>}
          {exported.isError && <FailureNote className="text-sm text-destructive" failure={failureOf(exported.error)} />}
        </div>
      </Row>
    </>
  );
}

const TELEMETRY = "发送匿名使用统计";

/** The switch for the anonymous usage statistics, and what they send (docs/ui.md#设置). */
function TelemetryRow() {
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: ["getTelemetry"], queryFn: () => call("getTelemetry", {}) });
  const save = useMutation({
    mutationFn: (enabled: boolean) => call("setTelemetry", { enabled }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["getTelemetry"] }),
  });
  const [open, setOpen] = useState(false);
  return (
    <SwitchRow
      label={TELEMETRY}
      summary="只有使用次数、版本和系统等，不含导师、邮件、材料、邮箱地址和账号，用于改进 Auto Email Sender。"
      control={
        <SwitchButton
          label={TELEMETRY}
          checked={status.data?.enabled ?? false}
          disabled={status.data === undefined || save.isPending}
          onClick={() => status.data && save.mutate(!status.data.enabled)}
        />
      }
    >
      <div>
        <Button variant="quiet" onClick={() => setOpen(true)}>
          查看发送的内容
        </Button>
      </div>
      {open && <TelemetryDialog onClose={() => setOpen(false)} />}
      {status.error && (
        <FailureNote className="text-sm text-destructive" lead="设置未能加载：" failure={failureOf(status.error)} />
      )}
      {save.error && (
        <FailureNote className="text-sm text-destructive" lead="设置未能保存：" failure={failureOf(save.error)} />
      )}
    </SwitchRow>
  );
}

/** "11月26日", of a date or a day as YYYY-MM-DD. */
function monthDay(day: string | Date): string {
  const [month, date] =
    typeof day === "string" ? day.split("-").slice(1).map(Number) : [day.getMonth() + 1, day.getDate()];
  return `${month}月${date}日`;
}

function TelemetryDialog({ onClose }: { onClose: () => void }) {
  const status = useQuery({ queryKey: ["getTelemetry"], queryFn: () => call("getTelemetry", {}) });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="w-[560px]">
        <DialogHeader>发送的内容</DialogHeader>
        <DialogBody className="flex flex-col gap-4 pb-5 text-sm">
          {status.error && <FailureNote className="text-destructive" failure={failureOf(status.error)} />}
          {status.data && <TelemetryReports {...status.data} />}
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

function TelemetryReports({ last, next }: TelemetryStatus) {
  return (
    <>
      <section className="flex flex-col gap-1.5">
        <h3 className="font-medium">
          {last
            ? `${monthDay(last.day)}的统计，${monthDay(new Date(last.sentAt))} ${time(last.sentAt)} 发出`
            : "上一份"}
        </h3>
        {last ? <TelemetryReport body={last.body} /> : <p className="text-muted-foreground">尚未发送过</p>}
      </section>
      {next !== null && (
        <section className="flex flex-col gap-1.5">
          <h3 className="font-medium">今天的统计，明天发出</h3>
          <TelemetryReport body={next} />
        </section>
      )}
    </>
  );
}

function TelemetryReport({ body }: { body: string }) {
  return (
    <pre className="max-h-72 overflow-auto rounded-md bg-muted p-3 text-xs whitespace-pre-wrap wrap-anywhere select-text">
      {body}
    </pre>
  );
}

/** A newer version opens the same dialog as the sidebar entry. */
function CheckUpdate() {
  const queryClient = useQueryClient();
  const status = useUpdate().data;
  const [open, setOpen] = useState(false);
  const [log, setLog] = useState(false);
  const check = useMutation({
    mutationFn: checkUpdate,
    onSuccess: (s) => {
      queryClient.setQueryData(["updateStatus"], s);
      setOpen(s.kind !== "current");
    },
  });
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button variant="quiet" disabled={check.isPending} onClick={() => check.mutate()}>
        {check.isPending ? "正在检查…" : "检查更新"}
      </Button>
      <Button variant="quiet" onClick={() => setLog(true)}>
        更新日志
      </Button>
      {log && <ChangelogDialog onClose={() => setLog(false)} />}
      {check.isSuccess && status?.kind === "current" && (
        <span className="text-sm text-muted-foreground">已是最新版本</span>
      )}
      {check.isError && <FailureNote className="text-sm text-destructive" failure={failureOf(check.error)} />}
      {open && status && status.kind !== "current" && <UpdateDialog status={status} onClose={() => setOpen(false)} />}
    </div>
  );
}

export function NotificationsSection() {
  return (
    <Section title="通知">
      {desktop && <SystemPermission />}
      <Toggle
        get="getReplyNotifications"
        set="setReplyNotifications"
        label="新回信时发系统通知"
        summary="应用不在前台时，导师回信会弹出系统通知"
      />
      <Toggle
        get="getBackgroundNotifications"
        set="setBackgroundNotifications"
        label="后台工作做完时通知"
        summary="应用不在前台时，匹配分析等后台工作完成后弹出系统通知；在前台时在内容页提醒"
      />
      <Toggle
        get="getTodoReminders"
        set="setTodoReminders"
        label="待办提醒"
        summary="有截止日期的待办，在截止前一天上午 9:00 弹出系统通知"
      />
    </Section>
  );
}

/** macOS lets the app show notifications only once the user allows it (docs/ui.md#后台). */
function SystemPermission() {
  const queryClient = useQueryClient();
  const permission = useQuery({ queryKey: ["notificationPermission"], queryFn: notificationPermission });
  // Changed in System Settings, it is read again when the window comes back to the front.
  useEffect(() => {
    const read = () => void queryClient.invalidateQueries({ queryKey: ["notificationPermission"] });
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [queryClient]);
  const request = useMutation({
    mutationFn: requestNotificationPermission,
    onSuccess: (state) => queryClient.setQueryData(["notificationPermission"], state),
  });
  const open = useMutation({ mutationFn: openNotificationSettings });
  if (permission.error) {
    return <FailureNote className="text-sm text-destructive" failure={failureOf(permission.error)} />;
  }
  if (permission.data !== "not_asked" && permission.data !== "denied") return null;
  return (
    <div className="flex flex-col gap-2 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-warning">
        <p className="flex items-start gap-2">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" strokeWidth={1.8} />
          {permission.data === "not_asked"
            ? "系统尚未允许 Auto Email Sender 发通知，以下通知都不会弹出"
            : "系统设置里关闭了 Auto Email Sender 的通知，以下通知都不会弹出"}
        </p>
        {permission.data === "denied" ? (
          <Button variant="quiet" size="sm" disabled={open.isPending} onClick={() => open.mutate()}>
            打开系统设置
          </Button>
        ) : request.isPending ? (
          <span className="text-muted-foreground">请在屏幕右上角的系统提示里选择</span>
        ) : (
          <Button variant="quiet" size="sm" onClick={() => request.mutate()}>
            允许通知
          </Button>
        )}
      </div>
      {(request.error ?? open.error) && (
        <FailureNote className="text-destructive" failure={failureOf(request.error ?? open.error)} />
      )}
    </div>
  );
}

/** What docs/design.md#联系 checks before sending; the rules always, AI 核对 when turned on. */
export function ChecksSection() {
  return (
    <Section title="发送前检查">
      <div className="text-sm text-muted-foreground">
        <p>草稿生成或修改后自动检查，问题列在正文下方，发送或批准时再提醒一次，可以忽略。总会检查：</p>
        <ul className="mt-1.5 list-disc pl-5">
          <li>占位符未替换，或留有“【请补充：……】”这样的标记</li>
          <li>正文提到附件，却未添加附件</li>
          <li>出现了任务中另一位导师的姓名</li>
          <li>正文未称呼导师</li>
          <li>最近 7 天内已联系过这位导师</li>
          <li>导师邮箱的域名查不到收信服务器</li>
        </ul>
      </div>
      <Toggle
        get="getAiFactCheck"
        set="setAiFactCheck"
        label="AI 核对"
        summary="用过 AI 起草或改写的信，由 AI 找出其中缺少依据的经历、成果和数字"
        help={{
          name: "fact-check",
          body: (
            <>
              <p>依据是个人资料和写信参考材料，找到的问题列在正文下方。</p>
              <p>核对时会把信、个人资料里的姓名和意向研究方向、写信参考材料发给模型服务商，每封多调用一次模型。</p>
            </>
          ),
        }}
      />
    </Section>
  );
}

function Toggle({
  get,
  set,
  label,
  summary,
  help,
}: {
  get: "getReplyNotifications" | "getBackgroundNotifications" | "getTodoReminders" | "getAiFactCheck";
  set: "setReplyNotifications" | "setBackgroundNotifications" | "setTodoReminders" | "setAiFactCheck";
  label: string;
  summary: string;
  help?: Explanation;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: [get], queryFn: () => call(get, {}) });
  const save = useMutation({
    mutationFn: (on: boolean) => call(set, { on }),
    onSuccess: async (_, on) => {
      await queryClient.cancelQueries({ queryKey: [get] });
      queryClient.setQueryData([get], on);
    },
  });
  return (
    <SwitchRow
      label={label}
      help={help}
      summary={summary}
      control={
        <SwitchButton
          label={label}
          checked={query.data ?? false}
          disabled={query.data === undefined || save.isPending}
          onClick={() => save.mutate(!query.data)}
        />
      }
    >
      {query.error && (
        <FailureNote className="text-sm text-destructive" lead="设置未能加载：" failure={failureOf(query.error)} />
      )}
      {save.error && (
        <FailureNote className="text-sm text-destructive" lead="设置未能保存：" failure={failureOf(save.error)} />
      )}
    </SwitchRow>
  );
}

export function SwitchButton({
  label,
  checked,
  disabled,
  onClick,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={onClick}
      className="group flex h-6 w-10 shrink-0 items-center rounded-full bg-input p-0.5 aria-checked:bg-primary disabled:opacity-50"
    >
      <span className="size-5 rounded-full bg-white shadow-sm transition-transform group-aria-checked:translate-x-4" />
    </button>
  );
}

/** Replies the AI reads as they come (docs/ui.md#交互); turning either on asks the provider consent first. */
export function ReplyProcessingSection() {
  return (
    <Section title="回信处理">
      <AiSwitch
        get="getAiReplyOutcome"
        set="setAiReplyOutcome"
        label="AI 标记回信结果"
        summary="AI 把导师的回信标为有意向、无名额、拒绝或无法判断"
        help={{
          name: "reply-outcome",
          body: (
            <>
              <p>开启后，导师的回信（包括已经收到的）会发给回信处理所用模型的服务商。</p>
              <p>不开启也可以在往来里手动标记。</p>
            </>
          ),
        }}
      />
      <AiSwitch
        get="getAiReplyTodos"
        set="setAiReplyTodos"
        label="回信待办"
        summary="AI 从导师的回信里找出要你做的事和截止时间，列进待办"
        help={{
          name: "reply-todos",
          body: (
            <>
              <p>开启后，导师的回信会发给回信处理所用模型的服务商；已经收到的只提取最近 14 天的。</p>
              <p>不开启也可以在往来里手动添加待办。</p>
            </>
          ),
        }}
      />
    </Section>
  );
}

function AiSwitch({
  get,
  set,
  label,
  summary,
  help,
}: {
  get: "getAiReplyOutcome" | "getAiReplyTodos";
  set: "setAiReplyOutcome" | "setAiReplyTodos";
  label: string;
  summary: string;
  help: Explanation;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: [get], queryFn: () => call(get, {}) });
  const save = useMutation({
    mutationFn: (enabled: boolean) => call(set, { enabled }),
    onSuccess: async (_, enabled) => {
      await queryClient.cancelQueries({ queryKey: [get] });
      queryClient.setQueryData([get], enabled);
      refreshReplyOutcomes(queryClient);
    },
  });
  const busy = query.data === undefined || save.isPending;
  return (
    <SwitchRow
      label={label}
      help={help}
      summary={summary}
      control={
        query.data ? (
          <SwitchButton label={label} checked disabled={busy} onClick={() => save.mutate(false)} />
        ) : (
          <ModelAction
            feature="reply"
            disabled={busy}
            onWrite={() => save.mutate(true)}
            renderTrigger={(props) => <SwitchButton label={label} checked={false} {...props} />}
          />
        )
      }
    >
      {query.error && (
        <FailureNote className="text-sm text-destructive" lead="设置未能加载：" failure={failureOf(query.error)} />
      )}
      {save.error && (
        <FailureNote className="text-sm text-destructive" lead="设置未能保存：" failure={failureOf(save.error)} />
      )}
    </SwitchRow>
  );
}

/** Whether the app starts with the computer; the system's login items keep it (docs/ui.md#交互). */
export function BackgroundSection() {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ["autostartEnabled"], queryFn: autostartEnabled });
  const save = useMutation({
    mutationFn: setAutostart,
    onSettled: () => queryClient.invalidateQueries({ queryKey: ["autostartEnabled"] }),
  });
  return (
    <Section title="后台运行">
      <SwitchRow
        label="开机时自动启动"
        summary="开机后在后台运行，不打开窗口，定时发送和收信不受影响"
        control={
          <SwitchButton
            label="开机时自动启动"
            checked={query.data ?? false}
            disabled={query.data === undefined || save.isPending}
            onClick={() => save.mutate(!query.data)}
          />
        }
      >
        {query.error && (
          <FailureNote
            className="text-sm text-destructive"
            lead="开机启动的设置未能读取："
            failure={failureOf(query.error)}
          />
        )}
        {save.error && <FailureNote className="text-sm text-destructive" failure={failureOf(save.error)} />}
      </SwitchRow>
      <p className="text-sm text-muted-foreground">
        关闭窗口后，应用也留在后台继续工作，可以从托盘或菜单栏里的图标打开或退出
      </p>
    </Section>
  );
}
