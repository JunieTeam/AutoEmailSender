import { useMutation } from "@tanstack/react-query";
import appIcon from "../../../docs/icon.svg";
import { exportLogs, startOver } from "@/api/app";
import { failureOf } from "@/api/call";
import type { StartupFailure as Failed } from "@/api/types";
import { Confirm } from "@/components/batch-bar";
import { FailureNote } from "@/components/failure";
import { Button } from "@/components/ui/button";
import { SUPPORT_ADDRESS } from "@/legal";
import { dragsWindow } from "@/host";
import { DailyBackups, RestoreFile } from "@/pages/backup";

/**
 * Shown in place of the app when the core could not start (docs/ui.md#页面). Signed-in state cannot
 * be read, so the developer is reached by email.
 */
export function StartupFailure({ failure }: { failure: Failed }) {
  const exported = useMutation({ mutationFn: exportLogs });
  const copy = useMutation({ mutationFn: () => navigator.clipboard.writeText(failure.diagnostic) });
  const afresh = useMutation({ mutationFn: startOver });
  return (
    <main className="grid h-dvh place-items-center p-6" {...dragsWindow()}>
      <div className="w-full max-w-[520px] rounded-xl bg-background p-8">
        <img src={appIcon} alt="" className="size-10" />
        <h1 className="mt-5 text-lg font-semibold">Auto Email Sender 未能启动</h1>
        <FailureNote className="mt-2 text-sm whitespace-pre-wrap text-muted-foreground" failure={failure.reason} />
        {failure.restorable && (
          <section className="mt-6 flex flex-col gap-2">
            <h2 className="font-medium">恢复备份</h2>
            <DailyBackups />
            <div className="mt-1.5 flex flex-wrap gap-2">
              <RestoreFile />
              <Confirm
                trigger={
                  <Button variant="ghost" disabled={afresh.isPending}>
                    从空白开始
                  </Button>
                }
                message="没有备份可用时，可以让应用像第一次打开那样启动。现在的数据移到备份目录里留着，不删除。开过云端备份的，登录后可以从云端恢复。"
                action="从空白开始"
                side="bottom"
                onConfirm={() => afresh.mutate()}
              />
            </div>
            {afresh.error && <FailureNote className="text-sm text-destructive" failure={failureOf(afresh.error)} />}
          </section>
        )}
        <div className="mt-6 flex items-center gap-3">
          <Button
            variant={failure.restorable ? "quiet" : "default"}
            disabled={exported.isPending}
            onClick={() => exported.mutate()}
          >
            导出日志
          </Button>
          {exported.data && <span className="text-sm text-muted-foreground">已导出</span>}
          {exported.isError && <FailureNote className="text-sm text-destructive" failure={failureOf(exported.error)} />}
        </div>
        <p className="mt-4 text-sm">
          仍未解决的，可将日志和问题说明发到 {SUPPORT_ADDRESS}
          <Button variant="quiet" size="sm" onClick={() => copy.mutate()}>
            {copy.isSuccess ? "已复制" : "复制诊断信息"}
          </Button>
        </p>
        {copy.isError && <p className="text-sm text-destructive">未能复制，请导出日志</p>}
      </div>
    </main>
  );
}
